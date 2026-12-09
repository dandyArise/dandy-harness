"""Pont LM Studio <-> dandy-bus : fait jouer un rôle (PO par défaut) à un modèle local.

Le modèle reçoit les outils du bus (récupérés par tools/list) au format OpenAI ; chaque
appel d'outil qu'il émet est exécuté sur le bus MCP, et le résultat lui est renvoyé,
jusqu'à sa réponse finale. Bibliothèque standard uniquement.

    python scripts/lmstudio_po.py "consigne" [--role po] [--model qwen/qwen4-35b-a3b]

Variables : LMSTUDIO_URL (défaut http://localhost:1234), LMSTUDIO_API_KEY (sinon le
fichier ~/.claude/skills/local-llm-dev/lmstudio.key), DANDY_BUS_URL (défaut
http://127.0.0.1:8787/mcp), jeton du bus lu dans data/token.
"""
import argparse
import json
import os
import pathlib
import sys
import time
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent


class Bus:
    """Client MCP Streamable HTTP minimal (initialize, tools/list, tools/call)."""

    def __init__(self, url, token):
        self.url, self.token, self.session, self.next_id = url, token, None, 1

    def _post(self, payload):
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "Authorization": f"Bearer {self.token}",
            "MCP-Protocol-Version": "2025-06-18",
        }
        if self.session:
            headers["Mcp-Session-Id"] = self.session
        req = urllib.request.Request(self.url, json.dumps(payload).encode(), headers)
        with urllib.request.urlopen(req, timeout=60) as resp:
            self.session = resp.headers.get("Mcp-Session-Id") or self.session
            body = resp.read().decode("utf-8")
            if "id" not in payload:
                return None
            if resp.headers.get("Content-Type", "").startswith("text/event-stream"):
                for line in body.splitlines():
                    if line.startswith("data:") and line[5:].strip():
                        msg = json.loads(line[5:])
                        if msg.get("id") == payload["id"]:
                            return msg
                raise RuntimeError(f"pas de réponse dans le flux SSE : {body[:300]}")
            return json.loads(body)

    def request(self, method, params=None):
        msg = {"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params or {}}
        self.next_id += 1
        resp = self._post(msg)
        if "error" in resp:
            raise RuntimeError(f"{method} : {resp['error']}")
        return resp["result"]

    def connect(self):
        self.request("initialize", {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "dandy-lmstudio-bridge", "version": "0.1"},
        })
        self._post({"jsonrpc": "2.0", "method": "notifications/initialized"})
        return self.request("tools/list")["tools"]

    def call(self, name, arguments):
        result = self.request("tools/call", {"name": name, "arguments": arguments})
        text = "\n".join(c.get("text", "") for c in result.get("content", []))
        return ("ERREUR : " if result.get("isError") else "") + text


def lmstudio_key():
    key = os.environ.get("LMSTUDIO_API_KEY", "")
    kf = pathlib.Path.home() / ".claude/skills/local-llm-dev/lmstudio.key"
    if not key and kf.exists():
        key = kf.read_text(encoding="utf-8").strip()
    return key


def chat(base, key, body):
    req = urllib.request.Request(
        base + "/v1/chat/completions", json.dumps(body).encode(),
        {"Content-Type": "application/json", **({"Authorization": f"Bearer {key}"} if key else {})},
    )
    with urllib.request.urlopen(req, timeout=900) as resp:
        return json.loads(resp.read().decode("utf-8"))


ROLES = {
    "po": "Product Owner / chef de projet : analyse fonctionnelle, besoins, user stories, critères d'acceptation",
    "architect": "architecte / tech lead : faisabilité, architecture, revue technique",
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("prompt")
    ap.add_argument("--role", default="po")
    ap.add_argument("--model", default=os.environ.get("LMSTUDIO_MODEL", "qwen/qwen4-35b-a3b"))
    ap.add_argument("--max-steps", type=int, default=8)
    a = ap.parse_args()

    token = (ROOT / "data/token").read_text(encoding="utf-8").strip()
    bus = Bus(os.environ.get("DANDY_BUS_URL", "http://127.0.0.1:8787/mcp"), token)
    tools = [{"type": "function", "function": {
        "name": t["name"], "description": t.get("description", ""), "parameters": t["inputSchema"]}}
        for t in bus.connect()]

    base = os.environ.get("LMSTUDIO_URL", "http://localhost:1234")
    key = lmstudio_key()
    messages = [
        {"role": "system", "content": (
            f"Tu es l'agent « {a.role} » ({ROLES.get(a.role, a.role)}) de l'équipe dandy harness. "
            "Tu communiques avec les autres agents uniquement via les outils read_messages et "
            f"post_message ; signe toujours tes messages avec author='{a.role}'. Réponds en français.")},
        {"role": "user", "content": a.prompt},
    ]
    t0, calls, usage = time.time(), 0, {"prompt_tokens": 0, "completion_tokens": 0}
    for _ in range(a.max_steps):
        resp = chat(base, key, {"model": a.model, "messages": messages, "tools": tools, "temperature": 0.3})
        for k in usage:
            usage[k] += resp.get("usage", {}).get(k, 0)
        msg = resp["choices"][0]["message"]
        messages.append({k: v for k, v in msg.items() if k in ("role", "content", "tool_calls")})
        if not msg.get("tool_calls"):
            print(msg.get("content", "").strip())
            break
        for tc in msg["tool_calls"]:
            name = tc["function"]["name"]
            try:
                args = json.loads(tc["function"].get("arguments") or "{}")
                out = bus.call(name, args)
            except Exception as e:  # erreur renvoyée au modèle pour qu'il corrige
                out = f"ERREUR : {e}"
            calls += 1
            print(f"[outil] {name}({json.dumps(args, ensure_ascii=False)[:200]}) -> {out[:200]}", file=sys.stderr)
            messages.append({"role": "tool", "tool_call_id": tc["id"], "content": out})
    else:
        print("ERREUR : nombre maximal d'étapes atteint", file=sys.stderr)
        sys.exit(1)
    print(f"[bilan] {calls} appels d'outils, {usage['prompt_tokens']}+{usage['completion_tokens']} jetons, "
          f"{time.time() - t0:.0f} s", file=sys.stderr)


if __name__ == "__main__":
    main()
