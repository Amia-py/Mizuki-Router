#!/usr/bin/env python3
"""WorkBuddy CN 浏览器登录：拿 token 写入 backends/workbuddy-cn-browser.json

流程与 WorkBuddy 桌面端一致：
  1. POST /v2/plugin/auth/state?platform=workbuddy  -> state + authUrl
  2. 浏览器完成登录
  3. 轮询 GET /v2/plugin/auth/token?state=...       -> accessToken / refreshToken
  4. GET /v2/plugin/login/account?state=...         -> uid

用法：
  python workbuddy-login.py            # 自动打开浏览器
  python workbuddy-login.py --url-only # 只打印登录链接，不自动打开
"""
import base64
import json
import os
import secrets
import sys
import time
import urllib.parse
import urllib.request
import webbrowser

BASE = "https://copilot.tencent.com"
APP_VERSION = "5.9.3"
OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                   "backends", "workbuddy-cn-browser.json")
HEADERS = {
    "Content-Type": "application/json",
    "Accept": "application/json",
    "User-Agent": "WorkBuddy/" + APP_VERSION,
}
NO_AUTH = {
    "X-No-Authorization": "true",
    "X-No-User-Id": "true",
    "X-No-Enterprise-Id": "true",
    "X-No-Department-Info": "true",
}


def call(method, path, headers=None, body=None, timeout=30):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={**HEADERS, **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        env = json.loads(r.read().decode("utf-8"))
    if env.get("code"):
        raise RuntimeError(f"code={env.get('code')} msg={env.get('msg') or env.get('message')}")
    return env.get("data")


def jwt_exp(token):
    try:
        payload = token.split(".")[1]
        payload += "=" * (-len(payload) % 4)
        return int(json.loads(base64.urlsafe_b64decode(payload)).get("exp") or 0)
    except Exception:
        return 0


def main():
    url_only = "--url-only" in sys.argv
    resume = "--resume" in sys.argv
    state_file = os.path.join(os.environ.get("TEMP", "."), "workbuddy-login-state.json")

    if resume:
        try:
            with open(state_file, encoding="utf-8") as f:
                state = json.load(f)
        except Exception as e:
            print("ERR: 没有可续用的登录状态：", e)
            return 1
        print("续用上次的登录状态，继续等待...")
    else:
        state = call("POST", "/v2/plugin/auth/state?platform=workbuddy", NO_AUTH, {})
        if not state or not state.get("state") or not state.get("authUrl"):
            print("ERR: 没有拿到登录地址", state)
            return 1

        u = urllib.parse.urlsplit(state["authUrl"])
        q = urllib.parse.parse_qsl(u.query)
        q = [(k, v) for k, v in q if k not in ("version", "loginSessionId")]
        q += [("version", APP_VERSION), ("loginSessionId", secrets.token_hex(16))]
        auth_url = urllib.parse.urlunsplit((u.scheme, u.netloc, u.path,
                                            urllib.parse.urlencode(q), u.fragment))
        state["authUrl"] = auth_url
        with open(state_file, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False)

        print("登录链接：\n" + auth_url + "\n")
        if url_only:
            print("请用浏览器打开上面的链接，登录你要签到的 WorkBuddy 账号。")
            print("登录完成后运行：python workbuddy-login.py --resume")
            return 0

        print("已尝试打开浏览器；请登录你要签到的 WorkBuddy 账号，脚本会自动等待（最长 5 分钟）...")
        try:
            webbrowser.open(auth_url)
        except Exception:
            pass

    st = urllib.parse.quote(state["state"], safe="")
    deadline = time.time() + 300
    token = None
    while time.time() < deadline:
        try:
            d = call("GET", "/v2/plugin/auth/token?state=" + st)
            if d and d.get("accessToken"):
                token = d
                break
        except Exception:
            pass
        time.sleep(2)

    if not token:
        print("ERR: 等待超时，未拿到 token。请重试。")
        return 1

    access = token["accessToken"]
    try:
        who = call("GET", "/v2/plugin/login/account?state=" + st, {
            "Authorization": "Bearer " + access,
            "X-Domain": token.get("domain") or "copilot.tencent.com",
            "X-No-User-Id": "true",
            "X-No-Enterprise-Id": "true",
        })
    except Exception as e:
        print("WARN: 账号信息获取失败，仍保存 token：", e)
        who = {}

    exp = 0
    if token.get("expiresAt"):
        exp = int(token["expiresAt"]) // 1000
    elif token.get("expiresIn"):
        exp = int(time.time()) + int(token["expiresIn"])
    if not exp:
        exp = jwt_exp(access)

    out = {
        "token": access,
        "refresh": token.get("refreshToken", ""),
        "uid": (who or {}).get("uid", ""),
        "domain": token.get("domain", ""),
        "exp": exp,
        "at": int(time.time() * 1000),
    }
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)

    uid = out["uid"]
    print(f"OK: token 已写入 {OUT}")
    print(f"    uid={uid or '(未知)'}  exp={exp or '(未知)'}")
    print("    请确认登录的是你要签到的账号；随后可运行 25-Auto-Token 签到。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
