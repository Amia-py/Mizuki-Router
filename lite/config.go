package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// TokenSource mirrors the tokenSource block in router-config.json.
type TokenSource struct {
	Type   string `json:"type"`
	File   string `json:"file"`
	Field  string `json:"field"`
	Target string `json:"target"`
	Name   string `json:"name"`
}

type Backend struct {
	ID            string            `json:"id"`
	Name          string            `json:"name"`
	Enabled       *bool             `json:"enabled"`
	Priority      int               `json:"priority"`
	Protocol      string            `json:"protocol"`
	BaseURL       string            `json:"baseUrl"`
	AuthScheme    string            `json:"authScheme"`
	RewriteSystem bool              `json:"rewriteSystem"`
	TokenSource   TokenSource       `json:"tokenSource"`
	BrowserState  string            `json:"browserState"`
	ExtraHeaders  map[string]string `json:"extraHeaders"`
	QuotaSignals  []string          `json:"quotaSignals"`
	Models        []string          `json:"models"`
}

func (b *Backend) IsEnabled() bool { return b == nil || b.Enabled == nil || *b.Enabled }

type Candidate struct {
	Backend string `json:"backend"`
	Model   string `json:"model"`
}

type VirtualModel struct {
	Description string      `json:"description"`
	Candidates  []Candidate `json:"candidates"`
}

type BlockedModel struct {
	Backend string `json:"backend"`
	Model   string `json:"model"`
}

type Config struct {
	Port             int                      `json:"port"`
	Host             string                   `json:"host"`
	DrainCooldownMs  int64                    `json:"drainCooldownMs"`
	MaxRetries       int                      `json:"maxRetries"`
	RequestTimeoutMs int64                    `json:"requestTimeoutMs"`
	Backends         []*Backend               `json:"backends"`
	VirtualModels    map[string]*VirtualModel `json:"virtualModels"`
	BlockedModels    []BlockedModel           `json:"blockedModels"`
}

func LoadConfig(path string) (*Config, string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, "", err
	}
	raw, err := os.ReadFile(abs)
	if err != nil {
		return nil, "", err
	}
	var cfg Config
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return nil, "", fmt.Errorf("parse %s: %w", abs, err)
	}
	if cfg.Port == 0 {
		cfg.Port = 8899
	}
	if cfg.Host == "" {
		cfg.Host = "127.0.0.1"
	}
	if cfg.DrainCooldownMs <= 0 {
		cfg.DrainCooldownMs = 900000
	}
	if cfg.MaxRetries <= 0 {
		cfg.MaxRetries = 3
	}
	if cfg.RequestTimeoutMs <= 0 {
		cfg.RequestTimeoutMs = 180000
	}
	if len(cfg.Backends) == 0 {
		return nil, "", fmt.Errorf("no backends in %s", abs)
	}
	return &cfg, filepath.Dir(abs), nil
}

// findConfig looks for router-config.json next to the exe, one level up, or in cwd.
func findConfig(explicit string) (string, error) {
	if explicit != "" {
		if _, err := os.Stat(explicit); err != nil {
			return "", err
		}
		return explicit, nil
	}
	var candidates []string
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		candidates = append(candidates,
			filepath.Join(dir, "router-config.json"),
			filepath.Join(dir, "..", "router-config.json"),
		)
	}
	if cwd, err := os.Getwd(); err == nil {
		candidates = append(candidates,
			filepath.Join(cwd, "router-config.json"),
			filepath.Join(cwd, "..", "router-config.json"),
		)
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return c, nil
		}
	}
	return "", fmt.Errorf("router-config.json not found (use -config)")
}

// resolvePath makes a config-relative path absolute. Absolute paths are kept.
func (r *Router) resolvePath(p string) string {
	if p == "" {
		return ""
	}
	if filepath.IsAbs(p) {
		return p
	}
	return filepath.Join(r.baseDir, filepath.FromSlash(p))
}

func splitList(s string) []string {
	fields := strings.FieldsFunc(s, func(r rune) bool { return r == ',' || r == ' ' || r == ';' })
	out := make([]string, 0, len(fields))
	for _, f := range fields {
		if f != "" {
			out = append(out, f)
		}
	}
	return out
}
