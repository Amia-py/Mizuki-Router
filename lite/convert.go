package main

import (
	"encoding/json"
	"regexp"
	"strings"
)

func asMap(v any) map[string]any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return nil
}

func asSlice(v any) []any {
	if s, ok := v.([]any); ok {
		return s
	}
	return nil
}

func asString(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case json.Number:
		return x.String()
	case float64:
		return jsonNumberString(x)
	case bool:
		if x {
			return "true"
		}
		return "false"
	}
	return ""
}

func jsonNumberString(f float64) string {
	b, _ := json.Marshal(f)
	return string(b)
}

func asFloat(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case json.Number:
		f, _ := x.Float64()
		return f
	case int:
		return float64(x)
	case int64:
		return float64(x)
	}
	return 0
}

func textOf(content any) string {
	if s, ok := content.(string); ok {
		return s
	}
	var b strings.Builder
	for _, c := range asSlice(content) {
		if m := asMap(c); m != nil {
			b.WriteString(asString(m["text"]))
		}
	}
	return b.String()
}

func imageURL(block map[string]any) string {
	src := asMap(block["source"])
	st := asString(src["type"])
	data := asString(src["data"])
	media := asString(src["media_type"])
	if media == "" {
		media = "image/png"
	}
	if st == "base64" && data != "" {
		return "data:" + media + ";base64," + data
	}
	if st == "url" && asString(src["url"]) != "" {
		return asString(src["url"])
	}
	if data != "" {
		return "data:" + media + ";base64," + data
	}
	if u := asString(block["url"]); u != "" {
		return u
	}
	return ""
}

func anthropicToChat(body map[string]any, rewrite bool) map[string]any {
	messages := make([]any, 0, 8)
	if sys := textOf(body["system"]); strings.TrimSpace(sys) != "" {
		if rewrite {
			sys = rewriteSystem(sys)
		}
		messages = append(messages, map[string]any{"role": "system", "content": sys})
	}
	for _, mi := range asSlice(body["messages"]) {
		m := asMap(mi)
		if m == nil {
			continue
		}
		role := "user"
		switch asString(m["role"]) {
		case "assistant":
			role = "assistant"
		case "system":
			role = "system"
		}
		content := m["content"]
		if s, ok := content.(string); ok {
			messages = append(messages, map[string]any{"role": role, "content": s})
			continue
		}
		if asSlice(content) == nil {
			messages = append(messages, map[string]any{"role": role, "content": ""})
			continue
		}
		text := ""
		images := make([]any, 0)
		flush := func() {
			if text == "" && len(images) == 0 {
				return
			}
			parts := make([]any, 0, 1+len(images))
			if text != "" {
				parts = append(parts, map[string]any{"type": "text", "text": text})
			}
			parts = append(parts, images...)
			var c any = parts
			if len(parts) == 1 && asString(asMap(parts[0])["type"]) == "text" {
				c = text
			}
			messages = append(messages, map[string]any{"role": role, "content": c})
			text = ""
			images = images[:0]
		}
		for _, bi := range asSlice(content) {
			b := asMap(bi)
			if b == nil {
				continue
			}
			switch asString(b["type"]) {
			case "text":
				text += asString(b["text"])
			case "image":
				if u := imageURL(b); u != "" {
					images = append(images, map[string]any{
						"type":      "image_url",
						"image_url": map[string]any{"url": u},
					})
				}
			case "tool_use":
				flush()
				input := b["input"]
				if input == nil {
					input = map[string]any{}
				}
				args, _ := json.Marshal(input)
				id := asString(b["id"])
				if id == "" {
					id = uid("call")
				}
				messages = append(messages, map[string]any{
					"role":    "assistant",
					"content": "",
					"tool_calls": []any{map[string]any{
						"id": id, "type": "function",
						"function": map[string]any{
							"name":      asString(b["name"]),
							"arguments": string(args),
						},
					}},
				})
			case "tool_result":
				flush()
				messages = append(messages, map[string]any{
					"role":         "tool",
					"tool_call_id": asString(b["tool_use_id"]),
					"content":      textOf(b["content"]),
				})
			case "thinking":
				messages = append(messages, map[string]any{
					"role":              "assistant",
					"content":           "",
					"reasoning_content": asString(b["thinking"]),
				})
			}
		}
		flush()
	}

	tools := make([]any, 0)
	for _, ti := range asSlice(body["tools"]) {
		t := asMap(ti)
		name := asString(t["name"])
		if name == "" {
			continue
		}
		params := t["input_schema"]
		if asMap(params) == nil {
			params = map[string]any{"type": "object", "properties": map[string]any{}}
		}
		tools = append(tools, map[string]any{
			"type": "function",
			"function": map[string]any{
				"name":        name,
				"description": asString(t["description"]),
				"parameters":  params,
			},
		})
	}

	out := map[string]any{
		"model":    body["model"],
		"messages": messages,
		"stream":   true,
	}
	if len(tools) > 0 {
		out["tools"] = tools
		tc := asMap(body["tool_choice"])
		choice := "auto"
		switch asString(tc["type"]) {
		case "any", "tool":
			choice = "required"
		case "none":
			choice = "none"
		}
		out["tool_choice"] = choice
	}
	if v, ok := body["max_tokens"]; ok && asFloat(v) != 0 {
		out["max_tokens"] = v
	}
	if stop := asSlice(body["stop_sequences"]); len(stop) > 0 {
		out["stop"] = stop
	}
	return out
}

func contentParts(raw any) (string, []any, string) {
	if s, ok := raw.(string); ok {
		return s, nil, ""
	}
	if asSlice(raw) == nil {
		return "", nil, ""
	}
	text := ""
	reasoning := ""
	parts := make([]any, 0)
	for _, pi := range asSlice(raw) {
		if pi == nil {
			continue
		}
		if s, ok := pi.(string); ok {
			text += s
			continue
		}
		p := asMap(pi)
		if p == nil {
			continue
		}
		switch asString(p["type"]) {
		case "input_text", "text", "output_text", "summary_text":
			text += asString(p["text"])
		case "reasoning_text":
			reasoning += asString(p["text"])
		case "input_image":
			u := asString(p["image_url"])
			if u == "" {
				u = asString(asMap(p["image_url"])["url"])
			}
			if u == "" {
				u = asString(p["url"])
			}
			if u != "" {
				parts = append(parts, map[string]any{
					"type":      "image_url",
					"image_url": map[string]any{"url": u},
				})
			}
		}
	}
	if len(parts) > 0 && text != "" {
		parts = append([]any{map[string]any{"type": "text", "text": text}}, parts...)
	}
	if len(parts) == 0 {
		parts = nil
	}
	return text, parts, reasoning
}

func responsesToChat(body map[string]any, rewrite bool) map[string]any {
	messages := make([]any, 0, 8)
	if instructions := textOf(body["instructions"]); strings.TrimSpace(instructions) != "" {
		if rewrite {
			instructions = rewriteSystem(instructions)
		}
		messages = append(messages, map[string]any{"role": "system", "content": instructions})
	}
	for _, ii := range asSlice(body["input"]) {
		item := asMap(ii)
		if item == nil {
			continue
		}
		typ := asString(item["type"])
		role := asString(item["role"])
		if typ == "message" || (typ == "" && role != "") {
			if role == "developer" {
				role = "system"
			}
			if role != "user" && role != "assistant" && role != "system" {
				role = "user"
			}
			text, parts, reasoning := contentParts(item["content"])
			var content any = text
			if parts != nil {
				content = parts
			}
			msg := map[string]any{"role": role, "content": content}
			if reasoning != "" {
				msg["reasoning_content"] = reasoning
			}
			messages = append(messages, msg)
			continue
		}
		switch typ {
		case "input_image":
			_, parts, _ := contentParts([]any{item})
			if parts != nil {
				messages = append(messages, map[string]any{"role": "user", "content": parts})
			}
		case "reasoning":
			raw := item["content"]
			if raw == nil {
				raw = item["summary"]
			}
			text, _, reasoning := contentParts(raw)
			t := reasoning
			if t == "" {
				t = text
			}
			if t != "" {
				messages = append(messages, map[string]any{
					"role":              "assistant",
					"content":           "",
					"reasoning_content": t,
				})
			}
		case "function_call_output", "custom_tool_call_output":
			text, parts, _ := contentParts(item["output"])
			var content any = text
			if parts != nil {
				content = parts
			}
			messages = append(messages, map[string]any{
				"role":         "tool",
				"tool_call_id": asString(item["call_id"]),
				"content":      content,
			})
		case "function_call", "custom_tool_call":
			input := item["input"]
			args := ""
			if s, ok := input.(string); ok {
				args = s
			} else if s := asString(item["arguments"]); s != "" {
				args = s
			} else {
				args = "{}"
			}
			id := asString(item["call_id"])
			if id == "" {
				id = asString(item["id"])
			}
			if id == "" {
				id = uid("call")
			}
			messages = append(messages, map[string]any{
				"role":    "assistant",
				"content": "",
				"tool_calls": []any{map[string]any{
					"id": id, "type": "function",
					"function": map[string]any{
						"name":      asString(item["name"]),
						"arguments": args,
					},
				}},
			})
		}
	}

	tools := make([]any, 0)
	for _, ti := range asSlice(body["tools"]) {
		t := asMap(ti)
		name := asString(t["name"])
		if name == "" {
			continue
		}
		params := t["parameters"]
		if asMap(params) == nil {
			params = map[string]any{"type": "object", "properties": map[string]any{}}
		}
		tools = append(tools, map[string]any{
			"type": "function",
			"function": map[string]any{
				"name":        name,
				"description": asString(t["description"]),
				"parameters":  params,
			},
		})
	}

	out := map[string]any{
		"model":    body["model"],
		"messages": messages,
		"stream":   true,
	}
	if len(tools) > 0 {
		out["tools"] = tools
	}
	if v, ok := body["max_output_tokens"]; ok && asFloat(v) != 0 {
		out["max_tokens"] = v
	}
	return out
}

var (
	reBillingHeader   = regexp.MustCompile(`x-anthropic-billing-header:[^\n]*`)
	reClaudeCodeLine  = regexp.MustCompile(`You are Claude Code, Anthropic's official CLI for Claude[^\n]*`)
	reClaudeCodeAny   = regexp.MustCompile(`You are Claude Code[^\n]*`)
	reClaudeCLI       = regexp.MustCompile(`Claude Code is available as a CLI[^\n]*`)
	reFastMode        = regexp.MustCompile(`Fast mode for Claude Code[^\n]*`)
	reClaudeCodeWord  = regexp.MustCompile(`\bClaude Code\b`)
	reAnthropicWord   = regexp.MustCompile(`\bAnthropic\b`)
	reClaudeAIWord    = regexp.MustCompile(`\bclaude\.ai\b`)
	reClaudeWord      = regexp.MustCompile(`\bClaude\b`)
)

func rewriteSystem(text string) string {
	if text == "" {
		return text
	}
	text = reBillingHeader.ReplaceAllString(text, "")
	text = strings.ReplaceAll(text, "You are a Claude agent, built on Anthropic's Claude Agent SDK.", "You are a helpful AI coding assistant.")
	text = reClaudeCodeLine.ReplaceAllString(text, "You are a helpful AI coding assistant.")
	text = reClaudeCodeAny.ReplaceAllString(text, "You are a helpful AI coding assistant.")
	text = strings.ReplaceAll(text, "You are a coding agent running in the Codex CLI, a terminal-based coding assistant. Codex CLI is an open source project led by OpenAI. You are expected to be precise, safe, and helpful.", "You are a helpful AI coding assistant.")
	text = reClaudeCLI.ReplaceAllString(text, "")
	text = reFastMode.ReplaceAllString(text, "")
	text = reClaudeCodeWord.ReplaceAllString(text, "the coding assistant")
	text = reAnthropicWord.ReplaceAllString(text, "the model provider")
	text = reClaudeAIWord.ReplaceAllString(text, "the web app")
	text = reClaudeWord.ReplaceAllString(text, "the assistant")
	return text
}
