package main

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

type cachedString struct {
	value string
	at    time.Time
}

var (
	wincredMu    sync.Mutex
	wincredCache = map[string]cachedString{}
)

func fileStringMap(path string) map[string]any {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return nil
	}
	return m
}

// readStateFile reads a config-relative state file. It falls back to the parent
// directory so a lite build placed in a subfolder can reuse the live tokens.
func (r *Router) readStateFile(p string) map[string]any {
	primary := r.resolvePath(p)
	if m := fileStringMap(primary); m != nil {
		return m
	}
	parent := filepath.Join(r.baseDir, "..", filepath.FromSlash(p))
	return fileStringMap(parent)
}

func stringField(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if s, ok := v.(string); ok && s != "" {
				return s
			}
		}
	}
	return ""
}

func numberField(m map[string]any, key string) float64 {
	v, ok := m[key]
	if !ok {
		return 0
	}
	switch x := v.(type) {
	case float64:
		return x
	case json.Number:
		f, _ := x.Float64()
		return f
	case int:
		return float64(x)
	}
	return 0
}

func (r *Router) readBrowserState(rel string) string {
	if rel == "" {
		return ""
	}
	m := r.readStateFile(rel)
	if m == nil {
		return ""
	}
	tok := stringField(m, "token", "accessToken", "access")
	if tok == "" {
		return ""
	}
	if exp := numberField(m, "exp"); exp > 0 && float64(time.Now().Unix()) >= exp-60 {
		return ""
	}
	return tok
}

func (r *Router) readTokenFile(ts TokenSource) string {
	if ts.File == "" {
		return ""
	}
	m := r.readStateFile(ts.File)
	if m == nil {
		return ""
	}
	field := ts.Field
	if field == "" {
		field = "token"
	}
	if v, ok := m[field]; ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return stringField(m, "token", "apiKey", "access")
}

// resolveToken implements the browserState > tokenSource priority used by router.cjs.
func (r *Router) resolveToken(b *Backend) string {
	if b == nil {
		return ""
	}
	if b.BrowserState != "" {
		if t := r.readBrowserState(b.BrowserState); t != "" {
			return t
		}
	}
	ts := b.TokenSource
	switch ts.Type {
	case "file":
		return r.readTokenFile(ts)
	case "env":
		if ts.Name == "" {
			return ""
		}
		return os.Getenv(ts.Name)
	case "wincred":
		if ts.Target == "" {
			return ""
		}
		return readWincred(ts.Target)
	}
	return ""
}

// readWincred reads a generic credential from Windows Credential Manager.
// It shells out to PowerShell because the Go stdlib has no CredRead binding.
func readWincred(target string) string {
	wincredMu.Lock()
	if c, ok := wincredCache[target]; ok && time.Since(c.at) < 5*time.Minute {
		wincredMu.Unlock()
		return c.value
	}
	wincredMu.Unlock()

	safe := strings.ReplaceAll(target, "'", "''")
	ps := `
$sig = @'
using System;
using System.Runtime.InteropServices;
public class CredMan {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public uint Type; public IntPtr TargetName; public IntPtr Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize; public IntPtr CredentialBlob;
    public uint Persist; public uint AttributeCount; public IntPtr Attributes;
    public IntPtr TargetAlias; public IntPtr UserName;
  }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CredReadW(string target, uint type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr credential);
}
'@; Add-Type -TypeDefinition $sig
$ptr=[IntPtr]::Zero
if(-not [CredMan]::CredReadW('__TARGET__',1,0,[ref]$ptr)){ exit 1 }
$c=[Runtime.InteropServices.Marshal]::PtrToStructure($ptr,[type][CredMan+CREDENTIAL])
$buf=New-Object byte[] $c.CredentialBlobSize
[Runtime.InteropServices.Marshal]::Copy($c.CredentialBlob,$buf,0,$c.CredentialBlobSize)
[CredMan]::CredFree($ptr)
$u=[Text.Encoding]::Unicode.GetString($buf).Trim([char]0)
$a=[Text.Encoding]::UTF8.GetString($buf).Trim([char]0)
if($a -match '^[ -~]+$' -and $a.Length -ge $u.Length){ Write-Output $a } else { Write-Output $u }
`
	ps = strings.ReplaceAll(ps, "__TARGET__", safe)
	cmd := exec.Command("powershell", "-NoProfile", "-NonInteractive", "-Command", ps)
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	value := strings.TrimSpace(string(out))
	wincredMu.Lock()
	wincredCache[target] = cachedString{value: value, at: time.Now()}
	wincredMu.Unlock()
	return value
}

func jwtExp(token string) int64 {
	parts := strings.Split(token, ".")
	if len(parts) < 2 {
		return 0
	}
	raw, err := base64URLDecode(parts[1])
	if err != nil {
		return 0
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return 0
	}
	switch v := m["exp"].(type) {
	case float64:
		return int64(v)
	case json.Number:
		n, _ := v.Int64()
		return n
	case string:
		n, _ := strconv.ParseInt(v, 10, 64)
		return n
	}
	return 0
}

func base64URLDecode(s string) ([]byte, error) {
	if m := len(s) % 4; m != 0 {
		s += strings.Repeat("=", 4-m)
	}
	return base64.URLEncoding.DecodeString(s)
}
