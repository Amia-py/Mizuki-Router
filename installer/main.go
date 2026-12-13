// Mizuki-Router Setup — 单文件 Windows 安装器。
// 内嵌 Lite 核心与配置，解压到目标目录后启动；不收集、不上传任何数据。
package main

import (
	"bufio"
	"embed"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

var in = bufio.NewReader(os.Stdin)

//go:embed payload/*
var payload embed.FS

const appName = "Mizuki-Router"

func main() {
	fmt.Println("=== Mizuki-Router 安装器 ===")
	fmt.Println()

	home, _ := os.UserHomeDir()
	def := filepath.Join(home, appName)
	target, _ := ask("安装目录", def)
	if target == "" {
		target = def
	}
	abs, err := filepath.Abs(target)
	if err != nil {
		die("路径无效: %v", err)
	}
	if strings.Contains(strings.ToLower(abs), strings.ToLower(home)) == false {
		fmt.Println("提示：装在用户目录外可能需要管理员权限。")
	}
	if err := os.MkdirAll(abs, 0o755); err != nil {
		die("无法创建目录 %s: %v", abs, err)
	}
	fmt.Printf("目标: %s\n\n", abs)

	// 释放内嵌文件
	n := 0
	err = fs.WalkDir(payload, "payload", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel("payload", p)
		if rel == "." {
			return nil
		}
		dst := filepath.Join(abs, filepath.FromSlash(rel))
		if d.IsDir() {
			return os.MkdirAll(dst, 0o755)
		}
		data, err := payload.ReadFile(p)
		if err != nil {
			return err
		}
		if err := os.WriteFile(dst, data, 0o644); err != nil {
			return err
		}
		n++
		fmt.Printf("  释放 %s\n", rel)
		return nil
	})
	if err != nil {
		die("释放文件失败: %v", err)
	}
	fmt.Printf("已释放 %d 个文件。\n\n", n)

	// 生成凭据目录说明（不写任何凭据）
	bd := filepath.Join(abs, "backends")
	_ = os.MkdirAll(bd, 0o755)
	notice := filepath.Join(bd, "README-凭据.txt")
	if _, err := os.Stat(notice); os.IsNotExist(err) {
		_ = os.WriteFile(notice, []byte(
			"把各后端的 token / key 放在本目录，文件名与 router-config.json 的 tokenSource.file 一致。\n"+
				"这些文件绝不入库。浏览器登录态（browserState）也放这里，优先于旧凭据。\n"), 0o644)
	}

	fmt.Println("下一步：")
	fmt.Println("  1. 按 README 把后端凭据放进 backends\\")
	fmt.Println("  2. 运行 install.ps1 启动并配置 Codex / Claude Code")
	fmt.Println()
	if askYN("现在启动 Lite 路由？", true) {
		exe := filepath.Join(abs, "router-lite.exe")
		cmd := exec.Command(exe)
		cmd.Dir = abs
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		if err := cmd.Start(); err != nil {
			fmt.Printf("启动失败: %v\n", err)
		} else {
			fmt.Printf("已启动 PID %d，端口取自 router-config.json（默认 8899）。\n", cmd.Process.Pid)
			fmt.Println("验证: Invoke-RestMethod http://127.0.0.1:8899/health")
		}
	}
	fmt.Println("\n完成。")
	_ = pause()
}

func ask(label, def string) (string, error) {
	fmt.Printf("%s [%s]: ", label, def)
	line, err := in.ReadString('\n')
	if err != nil && line == "" {
		return def, nil
	}
	line = strings.TrimSpace(line)
	if line == "" {
		return def, nil
	}
	return line, nil
}

func askYN(q string, def bool) bool {
	if def {
		fmt.Printf("%s [Y/n]: ", q)
	} else {
		fmt.Printf("%s [y/N]: ", q)
	}
	s, err := in.ReadString('\n')
	if err != nil && s == "" {
		return def
	}
	s = strings.ToLower(strings.TrimSpace(s))
	if s == "" {
		return def
	}
	return s == "y" || s == "yes"
}

func die(f string, a ...any) {
	fmt.Fprintf(os.Stderr, "错误: "+f+"\n", a...)
	_ = pause()
	os.Exit(1)
}

func pause() error {
	fmt.Print("\n按回车键退出...")
	_, err := in.ReadString('\n')
	return err
}
