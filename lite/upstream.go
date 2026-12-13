package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

const bridgeName = "bridge.cjs"

// callUpstream sends one chat request to a backend and feeds the reply into writer.
// It mirrors callUpstream() in router.cjs.
func (r *Router) callUpstream(backendID, model string, chat map[string]any, writer Writer, w http.ResponseWriter) (retry bool) {
	b := r.backends[backendID]
	if b == nil {
		return true
	}
	body := cloneMap(chat)
	body["model"] = model
	if b.RewriteSystem {
		if msgs, ok := body["messages"].([]any); ok {
			for _, mi := range msgs {
				if m := asMap(mi); m != nil {
					if asString(m["role"]) == "system" {
						if s, ok := m["content"].(string); ok {
							m["content"] = rewriteSystem(s)
						}
					}
				}
			}
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(r.cfg.RequestTimeoutMs)*time.Millisecond)
	defer cancel()

	var resp *http.Response
	var err error
	if isProtocol(b.Protocol) {
		resp, err = r.bridgeRequest(ctx, b, body)
	} else {
		resp, err = r.staticRequest(ctx, b, body)
	}
	if err != nil {
		r.markDrained(backendID, err.Error(), false)
		logf("backend %s request error: %v", backendID, err)
		return true
	}
	defer resp.Body.Close()

	if resp.StatusCode != 200 {
		errText, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
		quota := isQuotaSignal(b, resp.StatusCode, string(errText))
		r.markDrained(backendID, fmt.Sprintf("HTTP %d: %s", resp.StatusCode, truncate(string(errText), 200)), quota)
		return true
	}

	r.markHealthy(backendID)
	if !writer.NonStream() {
		h := w.Header()
		h.Set("Content-Type", "text/event-stream; charset=utf-8")
		h.Set("Cache-Control", "no-cache, no-transform")
		h.Set("Connection", "keep-alive")
		h.Set("X-Accel-Buffering", "no")
		h.Set("X-Router-Backend", backendID)
		w.WriteHeader(200)
	}
	writer.Start()

	finishReason := ""
	var usage map[string]any
	sawSSE := false
	var pending string
	sawData := false

	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 64<<10), 8<<20)
	consume := func(json map[string]any) {
		writer.Chunk(json)
		if u, ok := json["usage"].(map[string]any); ok {
			usage = u
		}
		choices := asSlice(json["choices"])
		if len(choices) == 0 {
			return
		}
		choice := asMap(choices[0])
		if fr := asString(choice["finish_reason"]); fr != "" {
			finishReason = fr
		}
		if msg := asMap(choice["message"]); msg != nil {
			if rc := asString(msg["reasoning_content"]); rc != "" {
				writer.Reasoning(rc)
			}
			switch c := msg["content"].(type) {
			case string:
				if c != "" {
					if b.RewriteSystem {
						c = stripThink(c)
					}
					if c != "" {
						writer.Text(c)
					}
				}
			case []any:
				var sb strings.Builder
				for _, pi := range c {
					if p := asMap(pi); p != nil {
						sb.WriteString(asString(p["text"]))
					}
				}
				txt := sb.String()
				if b.RewriteSystem {
					txt = stripThink(txt)
				}
				if txt != "" {
					writer.Text(txt)
				}
			}
			for _, tc := range asSlice(msg["tool_calls"]) {
				if m := asMap(tc); m != nil {
					writer.Tool(m)
				}
			}
		}
		if delta := asMap(choice["delta"]); delta != nil {
			if s := asString(delta["content"]); s != "" {
				if b.RewriteSystem {
					s = stripThink(s)
				}
				if s != "" {
					writer.Text(s)
				}
			}
			if s := asString(delta["reasoning_content"]); s != "" {
				writer.Reasoning(s)
			}
			for _, tc := range asSlice(delta["tool_calls"]) {
				if m := asMap(tc); m != nil {
					writer.Tool(m)
				}
			}
		}
	}

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "data:") {
			// Keep non-SSE bodies (ignored upstreams reply with one JSON object).
			if line != "" {
				pending += line + "\n"
			}
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "" || data == "[DONE]" {
			continue
		}
		var m map[string]any
		if json.Unmarshal([]byte(data), &m) != nil {
			continue
		}
		sawSSE = true
		sawData = true
		consume(m)
	}
	scanErr := scanner.Err()
	if scanErr != nil {
		logf("backend %s stream error: %v", backendID, scanErr)
	}
	if !sawSSE && !sawData && strings.TrimSpace(pending) != "" {
		var m map[string]any
		if json.Unmarshal([]byte(strings.TrimSpace(pending)), &m) == nil {
			consume(m)
		}
	}

	r.stateMu.Lock()
	if st := r.backendsState[backendID]; st != nil {
		st.Requests++
	}
	r.stateMu.Unlock()

	writer.Done(finishReason, usage, scanErr != nil)
	return false
}

func cloneMap(m map[string]any) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

func stripThink(s string) string {
	if !strings.Contains(s, "<think>") && !strings.Contains(s, "</think>") {
		return s
	}
	return strings.NewReplacer("<think>", "", "</think>", "").Replace(s)
}

func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

var thinkTagRe = regexp.MustCompile(`</?think>`)

func isProtocol(p string) bool {
	switch p {
	case "codearts", "qoder", "trae", "autoclaw":
		return true
	}
	return false
}

// staticRequest handles plain bearer/basic backends.
func (r *Router) staticRequest(ctx context.Context, b *Backend, body map[string]any) (*http.Response, error) {
	token := r.resolveToken(b)
	if token == "" {
		return nil, fmt.Errorf("no credential available")
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.BaseURL, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if b.AuthScheme == "basic" {
		req.Header.Set("Authorization", "Basic "+token)
	} else {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for k, v := range b.ExtraHeaders {
		req.Header.Set(k, v)
	}
	return r.client.Do(req)
}

// bridgeRequest runs the Node sidecar that owns the protocol adapters
// (codearts / trae / qoder / autoclaw) and streams its stdout back.
func (r *Router) bridgeRequest(ctx context.Context, b *Backend, body map[string]any) (*http.Response, error) {
	raw, err := json.Marshal(map[string]any{
		"protocol": b.Protocol,
		"backend":  b.ID,
		"body":     body,
	})
	if err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, r.nodePath, r.bridgePath)
	cmd.Dir = r.baseDir
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	go func() {
		_, _ = stdin.Write(raw)
		_ = stdin.Close()
	}()
	br := bufio.NewReaderSize(stdout, 64<<10)
	line, err := br.ReadString('\n')
	if err != nil {
		_ = cmd.Wait()
		msg := strings.TrimSpace(stderr.String())
		if strings.Contains(msg, "NO_CREDENTIAL") {
			return nil, fmt.Errorf("no credential available: %s", truncate(msg, 200))
		}
		return nil, fmt.Errorf("bridge: %v %s", err, truncate(msg, 200))
	}
	status := 0
	fmt.Sscanf(strings.TrimSpace(line), "HTTP/1.1 %d", &status)
	if status == 0 {
		status = 502
	}
	body2 := &bridgeBody{r: br, cmd: cmd, stderr: &stderr}
	return &http.Response{
		StatusCode: status,
		Body:       body2,
		Header:     make(http.Header),
	}, nil
}

type bridgeBody struct {
	r      *bufio.Reader
	cmd    *exec.Cmd
	stderr *bytes.Buffer
	closed bool
}

func (b *bridgeBody) Read(p []byte) (int, error) { return b.r.Read(p) }

func (b *bridgeBody) Close() error {
	if b.closed {
		return nil
	}
	b.closed = true
	err := b.cmd.Wait()
	if err != nil {
		msg := strings.TrimSpace(b.stderr.String())
		if msg != "" {
			logf("bridge exit: %v %s", err, truncate(msg, 300))
		}
	}
	return nil
}
