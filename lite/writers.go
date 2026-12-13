package main

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http"
	"sort"
	"strconv"
	"time"
)

type Writer interface {
	Start()
	Text(string)
	Reasoning(string)
	Tool(map[string]any)
	Chunk(map[string]any)
	Done(finishReason string, usage map[string]any, failed bool)
	NonStream() bool
	HasOutput() bool
}

func nowUnix() int64 { return time.Now().Unix() }

func uid(prefix string) string {
	return prefix + "_" + strconv.FormatInt(time.Now().UnixMilli(), 36) + "_" + randText(7)
}

func randText(n int) string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
	b := make([]byte, n)
	for i := range b {
		b[i] = alphabet[rand.Intn(len(alphabet))]
	}
	return string(b)
}

func flush(w http.ResponseWriter) {
	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}
}

func sse(w http.ResponseWriter, event string, data any) {
	b, _ := json.Marshal(data)
	fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, b)
	flush(w)
}

func sseData(w http.ResponseWriter, data any) {
	b, _ := json.Marshal(data)
	fmt.Fprintf(w, "data: %s\n\n", b)
	flush(w)
}

func usageInt(usage map[string]any, keys ...string) int64 {
	for _, k := range keys {
		if v, ok := usage[k]; ok {
			return int64(asFloat(v))
		}
	}
	return 0
}

// ---------------- Anthropic Messages ----------------

type anthTool struct {
	blockIdx int
	id       string
	name     string
	args     string
}

type AnthropicWriter struct {
	w         http.ResponseWriter
	model     string
	nonStream bool

	id      string
	next    int
	textIdx int
	thinkIdx int
	tools   map[int]*anthTool

	usage     map[string]any
	started   bool
	hasOutput bool
	textStr   string
	thinkStr  string
}

func NewAnthropicWriter(w http.ResponseWriter, model string, nonStream bool) *AnthropicWriter {
	return &AnthropicWriter{
		w: w, model: model, nonStream: nonStream,
		id: uid("msg"), textIdx: -1, thinkIdx: -1,
		tools: map[int]*anthTool{},
	}
}

func (a *AnthropicWriter) NonStream() bool { return a.nonStream }
func (a *AnthropicWriter) HasOutput() bool { return a.hasOutput }

func (a *AnthropicWriter) emit(event string, data any) {
	if a.nonStream {
		return
	}
	sse(a.w, event, data)
}

func (a *AnthropicWriter) Start() {
	a.started = true
	a.hasOutput = false
	if a.nonStream {
		return
	}
	a.emit("message_start", map[string]any{
		"type": "message_start",
		"message": map[string]any{
			"id": a.id, "type": "message", "role": "assistant", "model": a.model,
			"content": []any{}, "stop_reason": nil, "stop_sequence": nil,
			"usage": map[string]any{"input_tokens": 0, "output_tokens": 0},
		},
	})
}

func (a *AnthropicWriter) ensureText() {
	if a.textIdx >= 0 {
		return
	}
	a.hasOutput = true
	a.textIdx = a.next
	a.next++
	if a.nonStream {
		return
	}
	a.emit("content_block_start", map[string]any{
		"type": "content_block_start", "index": a.textIdx,
		"content_block": map[string]any{"type": "text", "text": ""},
	})
}

func (a *AnthropicWriter) closeText() {
	if a.textIdx < 0 {
		return
	}
	if !a.nonStream {
		a.emit("content_block_stop", map[string]any{"type": "content_block_stop", "index": a.textIdx})
	}
	a.textIdx = -1
}

func (a *AnthropicWriter) Text(t string) {
	if t == "" {
		return
	}
	a.ensureText()
	if a.nonStream {
		a.textStr += t
		return
	}
	a.emit("content_block_delta", map[string]any{
		"type": "content_block_delta", "index": a.textIdx,
		"delta": map[string]any{"type": "text_delta", "text": t},
	})
}

func (a *AnthropicWriter) Reasoning(t string) {
	if t == "" {
		return
	}
	a.hasOutput = true
	if a.thinkIdx < 0 {
		a.thinkIdx = a.next
		a.next++
		if !a.nonStream {
			a.emit("content_block_start", map[string]any{
				"type": "content_block_start", "index": a.thinkIdx,
				"content_block": map[string]any{"type": "thinking", "thinking": ""},
			})
		}
	}
	if a.nonStream {
		a.thinkStr += t
		return
	}
	a.emit("content_block_delta", map[string]any{
		"type": "content_block_delta", "index": a.thinkIdx,
		"delta": map[string]any{"type": "thinking_delta", "thinking": t},
	})
}

func (a *AnthropicWriter) Tool(tc map[string]any) {
	idx := int(asFloat(tc["index"]))
	e := a.tools[idx]
	if e == nil {
		a.closeText()
		a.hasOutput = true
		id := asString(tc["id"])
		if id == "" {
			id = uid("toolu")
		}
		fn := asMap(tc["function"])
		e = &anthTool{blockIdx: a.next, id: id, name: asString(fn["name"])}
		a.next++
		a.tools[idx] = e
		if !a.nonStream {
			a.emit("content_block_start", map[string]any{
				"type": "content_block_start", "index": e.blockIdx,
				"content_block": map[string]any{"type": "tool_use", "id": e.id, "name": e.name, "input": map[string]any{}},
			})
		}
	}
	if fn := asMap(tc["function"]); fn != nil {
		if args := asString(fn["arguments"]); args != "" {
			e.args += args
			if !a.nonStream {
				a.emit("content_block_delta", map[string]any{
					"type": "content_block_delta", "index": e.blockIdx,
					"delta": map[string]any{"type": "input_json_delta", "partial_json": args},
				})
			}
		}
	}
}

func (a *AnthropicWriter) Chunk(map[string]any) {}

func (a *AnthropicWriter) Done(finishReason string, usage map[string]any, failed bool) {
	stop := "end_turn"
	if failed {
		stop = "error"
	} else if finishReason == "tool_calls" || finishReason == "function_call" || len(a.tools) > 0 {
		stop = "tool_use"
	} else if finishReason == "length" {
		stop = "max_tokens"
	}

	if a.nonStream {
		content := make([]any, 0, 4)
		if a.thinkIdx >= 0 && a.thinkStr != "" {
			content = append(content, map[string]any{"type": "thinking", "thinking": a.thinkStr})
		}
		if a.textIdx >= 0 || a.textStr != "" {
			content = append(content, map[string]any{"type": "text", "text": a.textStr})
		}
		keys := make([]int, 0, len(a.tools))
		for k := range a.tools {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool { return a.tools[keys[i]].blockIdx < a.tools[keys[j]].blockIdx })
		for _, k := range keys {
			e := a.tools[k]
			var input any = map[string]any{}
			if e.args != "" {
				if err := json.Unmarshal([]byte(e.args), &input); err != nil {
					input = map[string]any{}
				}
			}
			content = append(content, map[string]any{"type": "tool_use", "id": e.id, "name": e.name, "input": input})
		}
		reply := map[string]any{
			"id": a.id, "type": "message", "role": "assistant", "model": a.model,
			"content": content, "stop_reason": stop, "stop_sequence": nil,
			"usage": map[string]any{
				"input_tokens":  usageInt(usage, "prompt_tokens", "input_tokens"),
				"output_tokens": usageInt(usage, "completion_tokens", "output_tokens"),
			},
		}
		a.w.Header().Set("Content-Type", "application/json; charset=utf-8")
		a.w.WriteHeader(200)
		_ = json.NewEncoder(a.w).Encode(reply)
		return
	}

	stops := make([]int, 0, 2+len(a.tools))
	if a.thinkIdx >= 0 {
		stops = append(stops, a.thinkIdx)
	}
	if a.textIdx >= 0 {
		stops = append(stops, a.textIdx)
	}
	for _, e := range a.tools {
		stops = append(stops, e.blockIdx)
	}
	sort.Ints(stops)
	for _, idx := range stops {
		sse(a.w, "content_block_stop", map[string]any{"type": "content_block_stop", "index": idx})
	}
	a.textIdx = -1
	a.thinkIdx = -1
	sse(a.w, "message_delta", map[string]any{
		"type":  "message_delta",
		"delta": map[string]any{"stop_reason": stop, "stop_sequence": nil},
		"usage": map[string]any{
			"input_tokens":  usageInt(usage, "prompt_tokens"),
			"output_tokens": usageInt(usage, "completion_tokens"),
		},
	})
	sse(a.w, "message_stop", map[string]any{"type": "message_stop"})
}

// ---------------- OpenAI Responses ----------------

type respTool struct {
	id   string
	name string
	args string
}

type ResponsesWriter struct {
	w     http.ResponseWriter
	model string

	id     string
	seq    int
	msgID  string
	reasonID string

	msgStarted    bool
	reasonStarted bool
	tools         map[int]*respTool
	answer        string
	thinking      string
	output        []map[string]any
	usage         map[string]any
	hasOutput     bool
}

func NewResponsesWriter(w http.ResponseWriter, model string) *ResponsesWriter {
	return &ResponsesWriter{
		w: w, model: model, id: uid("resp"),
		msgID: uid("msg"), reasonID: uid("rs"),
		tools: map[int]*respTool{},
	}
}

func (r *ResponsesWriter) NonStream() bool { return false }
func (r *ResponsesWriter) HasOutput() bool { return r.hasOutput }

func (r *ResponsesWriter) ev(typ string, extra map[string]any) {
	data := map[string]any{
		"id": uid("evt"), "object": "response.event", "type": typ,
		"created_at": nowUnix(), "sequence_number": r.seq + 1,
		"response_id": r.id,
	}
	r.seq++
	for k, v := range extra {
		data[k] = v
	}
	sse(r.w, typ, data)
}

func (r *ResponsesWriter) indexOf(id string) int {
	for i, o := range r.output {
		if asString(o["id"]) == id {
			return i
		}
	}
	return -1
}

func (r *ResponsesWriter) Start() {
	r.ev("response.created", map[string]any{
		"response": map[string]any{
			"id": r.id, "object": "response", "created_at": nowUnix(),
			"model": r.model, "status": "in_progress", "output": []any{},
			"parallel_tool_calls": true, "store": false, "metadata": map[string]any{},
		},
	})
}

func (r *ResponsesWriter) ensureMsg() {
	if r.msgStarted {
		return
	}
	r.hasOutput = true
	r.msgStarted = true
	r.output = append(r.output, map[string]any{"type": "message", "id": r.msgID})
	r.ev("response.output_item.added", map[string]any{
		"output_index": len(r.output) - 1,
		"item": map[string]any{
			"id": r.msgID, "type": "message", "role": "assistant", "status": "in_progress",
			"content": []any{map[string]any{"type": "output_text", "text": ""}},
		},
	})
}

func (r *ResponsesWriter) ensureReason() {
	if r.reasonStarted {
		return
	}
	r.hasOutput = true
	r.reasonStarted = true
	r.output = append(r.output, map[string]any{"type": "reasoning", "id": r.reasonID})
	r.ev("response.output_item.added", map[string]any{
		"output_index": len(r.output) - 1,
		"item": map[string]any{
			"id": r.reasonID, "type": "reasoning", "summary": []any{}, "status": "in_progress",
			"content": []any{map[string]any{"type": "reasoning_text", "text": ""}},
		},
	})
}

func (r *ResponsesWriter) Text(t string) {
	if t == "" {
		return
	}
	r.answer += t
	r.ensureMsg()
	r.ev("response.output_text.delta", map[string]any{
		"item_id": r.msgID, "output_index": r.indexOf(r.msgID), "content_index": 0, "delta": t,
	})
}

func (r *ResponsesWriter) Reasoning(t string) {
	if t == "" {
		return
	}
	r.thinking += t
	r.ensureReason()
	r.ev("response.reasoning_text.delta", map[string]any{
		"item_id": r.reasonID, "output_index": r.indexOf(r.reasonID), "content_index": 0, "delta": t,
	})
}

func (r *ResponsesWriter) Tool(tc map[string]any) {
	idx := int(asFloat(tc["index"]))
	e := r.tools[idx]
	if e == nil {
		r.hasOutput = true
		id := asString(tc["id"])
		if id == "" {
			id = uid("call")
		}
		fn := asMap(tc["function"])
		e = &respTool{id: id, name: asString(fn["name"])}
		r.tools[idx] = e
		r.output = append(r.output, map[string]any{"type": "function_call", "id": e.id})
		r.ev("response.output_item.added", map[string]any{
			"output_index": len(r.output) - 1,
			"item": map[string]any{
				"id": e.id, "call_id": e.id, "type": "function_call",
				"name": e.name, "arguments": "", "status": "in_progress",
			},
		})
	}
	if fn := asMap(tc["function"]); fn != nil {
		if args := asString(fn["arguments"]); args != "" {
			e.args += args
			r.ev("response.function_call_arguments.delta", map[string]any{
				"item_id": e.id, "output_index": r.indexOf(e.id), "delta": args,
			})
		}
	}
}

func (r *ResponsesWriter) Chunk(map[string]any) {}

func (r *ResponsesWriter) Done(finishReason string, usage map[string]any, failed bool) {
	items := make([]any, 0, 4)
	if r.reasonStarted {
		items = append(items, map[string]any{
			"id": r.reasonID, "type": "reasoning", "summary": []any{}, "status": "completed",
			"content": []any{map[string]any{"type": "reasoning_text", "text": r.thinking}},
		})
	}
	if r.msgStarted {
		items = append(items, map[string]any{
			"id": r.msgID, "type": "message", "role": "assistant", "status": "completed",
			"content": []any{map[string]any{"type": "output_text", "text": r.answer}},
		})
	}
	for _, e := range r.tools {
		items = append(items, map[string]any{
			"id": e.id, "call_id": e.id, "type": "function_call",
			"name": e.name, "arguments": e.args, "status": "completed",
		})
	}
	status := "completed"
	if failed {
		status = "failed"
	}
	resp := map[string]any{
		"id": r.id, "object": "response", "created_at": nowUnix(),
		"model": r.model, "status": status, "output": items,
		"parallel_tool_calls": true, "store": false, "metadata": map[string]any{},
	}
	if usage != nil {
		resp["usage"] = map[string]any{
			"input_tokens":  usageInt(usage, "prompt_tokens"),
			"output_tokens": usageInt(usage, "completion_tokens"),
			"total_tokens":  usageInt(usage, "total_tokens"),
		}
	}
	r.ev("response.completed", map[string]any{"response": resp})
}

// ---------------- Plain OpenAI chunks ----------------

type PlainWriter struct {
	w         http.ResponseWriter
	hasOutput bool
}

func NewPlainWriter(w http.ResponseWriter) *PlainWriter { return &PlainWriter{w: w} }

func (p *PlainWriter) NonStream() bool        { return false }
func (p *PlainWriter) HasOutput() bool        { return p.hasOutput }
func (p *PlainWriter) Start()                 {}
func (p *PlainWriter) Text(string)            {}
func (p *PlainWriter) Reasoning(string)       {}
func (p *PlainWriter) Tool(map[string]any)    {}
func (p *PlainWriter) Chunk(json map[string]any) {
	p.hasOutput = true
	sseData(p.w, json)
}
func (p *PlainWriter) Done(string, map[string]any, bool) {
	fmt.Fprint(p.w, "data: [DONE]\n\n")
	flush(p.w)
}
