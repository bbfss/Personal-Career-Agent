"""OAuth 授权码、PKCE 及 Google / Microsoft REST 请求。"""

from __future__ import annotations

import base64
import hashlib
import json
import secrets
import time
from dataclasses import dataclass
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

PROVIDERS = {
    "google": (
        "https://accounts.google.com/o/oauth2/v2/auth",
        "https://oauth2.googleapis.com/token",
        "https://openidconnect.googleapis.com/v1/userinfo",
    ),
    "microsoft": (
        "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
        "https://login.microsoftonline.com/common/oauth2/v2.0/token",
        "https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName,displayName",
    ),
}


class OAuthError(ValueError):
    pass


def request_json(url: str, *, method: str = "GET", token: str = "", query: dict | None = None,
                 form: dict | None = None, body: dict | None = None) -> dict[str, Any]:
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if query:
        url += "?" + urlencode(query)
    data = None
    if form is not None:
        data = urlencode(form).encode()
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    elif body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    try:
        with urlopen(Request(url, data=data, headers=headers, method=method), timeout=10) as response:
            raw = response.read()
        result = json.loads(raw) if raw else {}
    except HTTPError as e:
        raise OAuthError(f"服务商请求失败（HTTP {e.code}）") from None
    except (URLError, OSError, ValueError):
        raise OAuthError("服务商连接失败或返回格式无效") from None
    if not isinstance(result, dict) or result.get("error"):
        raise OAuthError("服务商返回错误")
    return result


@dataclass
class PendingGrant:
    plugin_id: str
    redirect_uri: str
    verifier: str
    expires: float


class OAuth:
    def __init__(self):
        self.pending: dict[str, PendingGrant] = {}

    def begin(self, plugin: dict, config: dict, redirect_uri: str) -> str:
        if not config.get("client_id") or not config.get("client_secret"):
            raise OAuthError("请先在插件配置中填写 Client ID 和 Client Secret")
        provider = plugin["oauth"]["provider"]
        state = secrets.token_urlsafe(32)
        verifier = secrets.token_urlsafe(48)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
        now = time.monotonic()
        self.pending = {key: grant for key, grant in self.pending.items() if grant.expires > now}
        self.pending[state] = PendingGrant(plugin["id"], redirect_uri, verifier, now + 600)
        params = {
            "client_id": config["client_id"], "redirect_uri": redirect_uri,
            "response_type": "code", "scope": " ".join(plugin["oauth"]["scopes"]),
            "state": state, "code_challenge": challenge, "code_challenge_method": "S256",
        }
        if provider == "google":
            params.update(access_type="offline", prompt="consent")
        return f"{PROVIDERS[provider][0]}?{urlencode(params)}"

    def cancel(self, plugin_id: str) -> None:
        self.pending = {key: grant for key, grant in self.pending.items() if grant.plugin_id != plugin_id}

    def consume(self, state: str) -> PendingGrant:
        grant = self.pending.pop(state, None)
        if not grant or grant.expires <= time.monotonic():
            raise OAuthError("授权会话已过期或无效，请重新连接")
        return grant


def exchange(plugin: dict, config: dict, **form: str) -> dict[str, Any]:
    provider = plugin["oauth"]["provider"]
    fields = {**form, "client_id": config["client_id"], "client_secret": config["client_secret"]}
    result = request_json(PROVIDERS[provider][1], method="POST", form=fields)
    if not result.get("access_token"):
        raise OAuthError("服务商未返回访问令牌，请重新授权")
    return {
        "access_token": result["access_token"],
        "refresh_token": result.get("refresh_token") or form.get("refresh_token"),
        "expires_at": time.time() + int(result.get("expires_in", 3600)),
    }


def account_name(plugin: dict, token: str) -> str:
    provider = plugin["oauth"]["provider"]
    account = request_json(PROVIDERS[provider][2], token=token)
    name = account.get("email") if provider == "google" else (
        account.get("mail") or account.get("userPrincipalName") or account.get("displayName"))
    if not name:
        raise OAuthError("服务商未返回账号名，请检查授权范围后重试")
    return name
