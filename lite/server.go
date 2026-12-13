package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"os/exec"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

type BackendState struct {
	Status       string
	DrainedUntil int64
	LastError    string
	Requests     int64
	Failures     int64
}

type Router struct {
	cfg        *Config
	baseDir    string
	backends   map[string]*Backend
	order      []*Backend
	stateMu    sync.Mutex
	backendsState map[string]*BackendState
	client     *http.Client
	nodePath   string
	bridgePath string
	logger     *log.Logger
}

func NewRouter(cfg *Config, baseDir string) *Router {
	r := &Router{
		cfg:           cfg,
		baseDir:       baseDir,
		backends:      make(map[string]*Backend, len(cfg.Backends)),
		backendsState: make(map[string]*BackendState, len(cfg.Backends)),
		client: &http.Client{
			Transport: &http.Transport{
				Proxy:                 http.ProxyFromEnvironment,
				MaxIdleConns:          64,
				IdleConnTimeout:       90 * time.Second,
				TLSHandshakeTimeout:   20 * time.Second,
				ResponseHeaderTimeout: 120 * time.Second,
				ForceAttemptHTTP2:     true,
			},
		},
		nodePath:   findNode(),
		bridgePath: filepath.Join(baseDir, bridgeName),
		logger:     log.New(os.Stderr, "", log.LstdFlags),
	}
	for _, b := range cfg.Backends {
		if b == nil {
			continue
		}
		r.backends[b.ID] = b
		r.order = append(r.order, b)
		r.backendsState[b.ID] = &BackendState{Status: "healthy"}
	}
	sort.SliceStable(r.order, func(i, j int) bool { return r.order[i].Priority < r.order[j].Priority })
	return r
}

func logf(format string, args ...any) {
	log.Printf(format, args...)
}

func findNode() string {
	if p := os.Getenv("MIZUKI_NODE"); p != "" {
		return p
	}
	if p, err := exec.LookPath("node"); err == nil {
		return p
	}
	if _, err := os.Stat(`D:\nodejs\node.exe`); err == nil {
		return `D:\nodejs\node.exe`
	}
	return "node"
}

func (r *Router) normalize(id string) *BackendState {
	st := r.backendsState[id]
	if st == nil {
		return &BackendState{Status: "unknown"}
	}
	if st.Status == "drained" && time.Now().UnixMilli() >= st.DrainedUntil {
		st.Status = "healthy"
		st.DrainedUntil = 0
		st.LastError = ""
		logf("backend %s cooldown expired -> healthy", id)
	}
	return st
}

func (r *Router) markDrained(id, reason string, quota bool) {
	r.stateMu.Lock()
	defer r.stateMu.Unlock()
	st := r.backendsState[id]
	if st == nil {
		return
	}
	st.Status = "drained"
	st.DrainedUntil = time.Now().UnixMilli() + r.cfg.DrainCooldownMs
	st.LastError = truncate(reason, 300)
	st.Failures++
	logf("backend %s DRAINED (quota=%v): %s cooldown=%dms", id, quota, st.LastError, r.cfg.DrainCooldownMs)
}

func (r *Router) markHealthy(id string) {
	r.stateMu.Lock()
	defer r.stateMu.Unlock()
	if st := r.backendsState[id]; st != nil {
		st.Status = "healthy"
		st.Failures = 0
		st.LastError = ""
	}
}

func (r *Router) backendUsable(id string) bool {
	b := r.backends[id]
	if b == nil || !b.IsEnabled() {
		return false
	}
	r.stateMu.Lock()
	defer r.stateMu.Unlock()
	return r.normalize(id).Status != "drained"
}

func (r *Router) isBlocked(backendID, model string) bool {
	for _, bm := range r.cfg.BlockedModels {
		if bm.Backend == backendID && bm.Model == model {
			return true
		}
	}
	return false
}

func (r *Router) pickCandidates(model string) []Candidate {
	if strings.HasPrefix(model, "claude-code-side-query") || strings.HasPrefix(model, "claude_code_side_query") || strings.HasPrefix(model, "auto-mode-classifier") {
		if vm := r.cfg.VirtualModels["claude-code-side-query"]; vm != nil {
			return filterBlocked(vm.Candidates, r.isBlocked)
		}
	}
	if vm := r.cfg.VirtualModels[model]; vm != nil {
		return filterBlocked(vm.Candidates, r.isBlocked)
	}
	var list []Candidate
	for _, b := range r.order {
		for _, m := range b.Models {
			if m == model && !r.isBlocked(b.ID, model) {
				list = append(list, Candidate{Backend: b.ID, Model: model})
				break
			}
		}
	}
	if len(list) == 0 {
		for _, b := range r.order {
			def := model
			if len(b.Models) > 0 {
				def = b.Models[0]
			}
			if b.IsEnabled() && !r.isBlocked(b.ID, def) {
				list = append(list, Candidate{Backend: b.ID, Model: def})
			}
		}
	}
	return list
}

func filterBlocked(in []Candidate, blocked func(string, string) bool) []Candidate {
	out := make([]Candidate, 0, len(in))
	for _, c := range in {
		if !blocked(c.Backend, c.Model) {
			out = append(out, c)
		}
	}
	return out
}

var quotaCache sync.Map

func isQuotaSignal(b *Backend, status int, bodyText string) bool {
	if status == 429 || status == 402 {
		return true
	}
	text := strings.ToLower(truncate(bodyText, 1000))
	for _, p := range b.QuotaSignals {
		if p == "" {
			continue
		}
		v, ok := quotaCache.Load(p)
		if !ok {
			re, err := regexp.Compile("(?i)" + p)
			if err != nil {
				v = nil
			} else {
				v = re
			}
			quotaCache.Store(p, v)
		}
		if re, ok := v.(*regexp.Regexp); ok && re != nil {
			if re.MatchString(text) {
				return true
			}
		} else if strings.Contains(text, strings.ToLower(p)) {
			return true
		}
	}
	return false
}

func (r *Router) dispatch(w http.ResponseWriter, chat map[string]any, factory func(http.ResponseWriter, string) Writer, modelLabel string) {
	candidates := r.pickCandidates(asString(chat["model"]))
	if len(candidates) == 0 {
		sendJSON(w, 400, map[string]any{"error": map[string]any{"message": "no backend for model " + asString(chat["model"])}})
		return
	}
	lastErr := "unknown"
	for attempt := 0; attempt < r.cfg.MaxRetries; attempt++ {
		var pick *Candidate
		for i := range candidates {
			if r.backendUsable(candidates[i].Backend) {
				pick = &candidates[i]
				break
			}
		}
		if pick == nil {
			sendJSON(w, 503, map[string]any{"error": map[string]any{"message": "all backends drained. last: " + lastErr}})
			return
		}
		logf("dispatch attempt=%d model=%s -> %s/%s", attempt+1, asString(chat["model"]), pick.Backend, pick.Model)
		writer := factory(w, modelLabel)
		if !r.callUpstream(pick.Backend, pick.Model, chat, writer, w) {
			return
		}
		r.stateMu.Lock()
		if st := r.backendsState[pick.Backend]; st != nil && st.LastError != "" {
			lastErr = st.LastError
		}
		r.stateMu.Unlock()
	}
	sendJSON(w, 503, map[string]any{"error": map[string]any{"message": "all retries exhausted. last: " + lastErr}})
}

func readBody(req *http.Request) (map[string]any, error) {
	raw, err := io.ReadAll(io.LimitReader(req.Body, 32<<20))
	if err != nil {
		return nil, err
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("invalid json")
	}
	return m, nil
}

func sendJSON(w http.ResponseWriter, status int, obj any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	_ = enc.Encode(obj)
}

func (r *Router) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, req *http.Request) {
		type bj struct {
			ID           string   `json:"id"`
			Name         string   `json:"name"`
			Enabled      bool     `json:"enabled"`
			Status       string   `json:"status"`
			TokenPresent bool     `json:"tokenPresent"`
			Requests     int64    `json:"requests"`
			Failures     int64    `json:"failures"`
			DrainedUntil any      `json:"drainedUntil"`
			LastError    string   `json:"lastError"`
			Models       []string `json:"models"`
		}
		out := make([]bj, 0, len(r.order))
		for _, b := range r.order {
			r.stateMu.Lock()
			st := r.normalize(b.ID)
			status := st.Status
			var drain any
			if st.DrainedUntil > 0 {
				drain = time.UnixMilli(st.DrainedUntil).UTC().Format(time.RFC3339)
			}
			reqs, fails, lastErr := st.Requests, st.Failures, st.LastError
			r.stateMu.Unlock()
			out = append(out, bj{
				ID: b.ID, Name: b.Name, Enabled: b.IsEnabled(), Status: status,
				TokenPresent: r.resolveToken(b) != "", Requests: reqs, Failures: fails,
				DrainedUntil: drain, LastError: lastErr, Models: b.Models,
			})
		}
		models := make([]string, 0, len(r.cfg.VirtualModels))
		for k := range r.cfg.VirtualModels {
			models = append(models, k)
		}
		sort.Strings(models)
		sendJSON(w, 200, map[string]any{"ok": true, "port": r.cfg.Port, "backends": out, "virtualModels": models})
	})
	mux.HandleFunc("/v1/models", r.handleModels)
	mux.HandleFunc("/models", r.handleModels)
	mux.HandleFunc("/admin/drain", func(w http.ResponseWriter, req *http.Request) {
		if req.Method != http.MethodPost {
			sendJSON(w, 404, map[string]any{"error": "not found"})
			return
		}
		body, err := readBody(req)
		if err != nil {
			sendJSON(w, 400, map[string]any{"error": err.Error()})
			return
		}
		id := asString(body["id"])
		if r.backends[id] == nil {
			sendJSON(w, 404, map[string]any{"error": "unknown backend"})
			return
		}
		reason := asString(body["reason"])
		if reason == "" {
			reason = "manual drain"
		}
		r.markDrained(id, reason, false)
		sendJSON(w, 200, map[string]any{"ok": true, "id": id})
	})
	mux.HandleFunc("/admin/recover", func(w http.ResponseWriter, req *http.Request) {
		if req.Method != http.MethodPost {
			sendJSON(w, 404, map[string]any{"error": "not found"})
			return
		}
		body, err := readBody(req)
		if err != nil {
			sendJSON(w, 400, map[string]any{"error": err.Error()})
			return
		}
		id := asString(body["id"])
		if r.backends[id] == nil {
			sendJSON(w, 404, map[string]any{"error": "unknown backend"})
			return
		}
		r.stateMu.Lock()
		if st := r.backendsState[id]; st != nil {
			st.Status = "healthy"
			st.DrainedUntil = 0
			st.LastError = ""
		}
		r.stateMu.Unlock()
		sendJSON(w, 200, map[string]any{"ok": true, "id": id})
	})
	mux.HandleFunc("/v1/messages", func(w http.ResponseWriter, req *http.Request) {
		if req.Method != http.MethodPost {
			sendJSON(w, 404, map[string]any{"error": "not found"})
			return
		}
		body, err := readBody(req)
		if err != nil {
			sendJSON(w, 400, map[string]any{"error": map[string]any{"type": "invalid_request_error", "message": err.Error()}})
			return
		}
		rewrite := r.rewriteFor(asString(body["model"]))
		chat := anthropicToChat(body, rewrite)
		nonStream := body["stream"] != true
		r.dispatch(w, chat, func(wr http.ResponseWriter, m string) Writer {
			return NewAnthropicWriter(wr, m, nonStream)
		}, asString(body["model"]))
	})
	mux.HandleFunc("/v1/responses", func(w http.ResponseWriter, req *http.Request) {
		if req.Method != http.MethodPost {
			sendJSON(w, 404, map[string]any{"error": "not found"})
			return
		}
		body, err := readBody(req)
		if err != nil {
			sendJSON(w, 400, map[string]any{"error": map[string]any{"message": err.Error()}})
			return
		}
		rewrite := r.rewriteFor(asString(body["model"]))
		chat := responsesToChat(body, rewrite)
		r.dispatch(w, chat, func(wr http.ResponseWriter, m string) Writer {
			return NewResponsesWriter(wr, m)
		}, asString(body["model"]))
	})
	mux.HandleFunc("/v1/chat/completions", func(w http.ResponseWriter, req *http.Request) {
		if req.Method != http.MethodPost {
			sendJSON(w, 404, map[string]any{"error": "not found"})
			return
		}
		body, err := readBody(req)
		if err != nil {
			sendJSON(w, 400, map[string]any{"error": map[string]any{"message": err.Error()}})
			return
		}
		r.dispatch(w, body, func(wr http.ResponseWriter, m string) Writer {
			return NewPlainWriter(wr)
		}, asString(body["model"]))
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, req *http.Request) {
		sendJSON(w, 404, map[string]any{"error": "not found"})
	})
	return mux
}

func (r *Router) handleModels(w http.ResponseWriter, req *http.Request) {
	type item struct {
		ID          string `json:"id"`
		Object      string `json:"object"`
		OwnedBy     string `json:"owned_by"`
		Description string `json:"description,omitempty"`
	}
	data := make([]item, 0, 64)
	seen := map[string]bool{}
	for id, vm := range r.cfg.VirtualModels {
		desc := ""
		if vm != nil {
			desc = vm.Description
		}
		data = append(data, item{ID: id, Object: "model", OwnedBy: "Mizuki-Router", Description: desc})
		seen[id] = true
	}
	for _, b := range r.order {
		for _, m := range b.Models {
			if !seen[m] {
				seen[m] = true
				data = append(data, item{ID: m, Object: "model", OwnedBy: b.ID})
			}
		}
	}
	sort.SliceStable(data, func(i, j int) bool { return data[i].ID < data[j].ID })
	sendJSON(w, 200, map[string]any{"object": "list", "data": data})
}

func (r *Router) rewriteFor(model string) bool {
	cands := r.pickCandidates(model)
	if len(cands) == 0 {
		return false
	}
	if b := r.backends[cands[0].Backend]; b != nil {
		return b.RewriteSystem
	}
	return false
}

func main() {
	configPath := flag.String("config", "", "path to router-config.json")
	flag.Parse()
	path, err := findConfig(*configPath)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	cfg, baseDir, err := LoadConfig(path)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if v := os.Getenv("UNI_ROUTER_PORT"); v != "" {
		fmt.Sscanf(v, "%d", &cfg.Port)
	}
	router := NewRouter(cfg, baseDir)
	addr := fmt.Sprintf("%s:%d", cfg.Host, cfg.Port)
	logf("Mizuki-Router Lite listening on http://%s", addr)
	names := make([]string, 0, len(router.order))
	for _, b := range router.order {
		suffix := ""
		if !b.IsEnabled() {
			suffix = "(off)"
		}
		names = append(names, b.ID+suffix)
	}
	logf("backends: %s", strings.Join(names, ", "))
	srv := &http.Server{
		Addr:              addr,
		Handler:           router.routes(),
		ReadHeaderTimeout: 15 * time.Second,
	}
	if err := srv.ListenAndServe(); err != nil {
		logf("server error: %v", err)
		os.Exit(1)
	}
}
