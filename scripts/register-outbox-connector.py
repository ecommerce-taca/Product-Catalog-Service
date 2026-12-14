import json
import os
import sys
import time
import urllib.error
import urllib.request

CONNECT_URL = os.environ.get("KAFKA_CONNECT_URL", "http://kafka-connect:8083").rstrip("/")
CONFIG_PATH = os.environ.get("CONNECTOR_CONFIG_PATH", "/config/outbox-connector.local.json")
WAIT_TIMEOUT_SEC = int(os.environ.get("WAIT_TIMEOUT_SEC", "60"))


def http_json(method: str, path: str, payload=None):
    url = f"{CONNECT_URL}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            body = resp.read().decode("utf-8")
            return resp.status, json.loads(body) if body else None
    except urllib.error.HTTPError as err:
        body = err.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(body) if body else None
        except json.JSONDecodeError:
            parsed = body
        return err.code, parsed


def wait_for_connect():
    deadline = time.time() + WAIT_TIMEOUT_SEC
    while time.time() < deadline:
        try:
            status, _ = http_json("GET", "/connectors")
            if status == 200:
                print(f"[kafka-connect-init] Kafka Connect REST API ready at {CONNECT_URL}")
                return
        except Exception:
            pass
        time.sleep(2)
    print(f"[kafka-connect-init] ERROR: Kafka Connect REST API not ready within {WAIT_TIMEOUT_SEC}s", file=sys.stderr)
    sys.exit(1)


def main():
    with open(CONFIG_PATH, "r", encoding="utf-8") as f:
        desired = json.load(f)

    name = desired["name"]
    desired_config = {k: str(v) for k, v in desired["config"].items()}

    wait_for_connect()

    status, _ = http_json("GET", f"/connectors/{name}")
    if status == 404:
        print(f"[kafka-connect-init] Connector '{name}' not found; creating...")
        post_status, post_body = http_json("POST", "/connectors", desired)
        if post_status not in (200, 201):
            print(f"[kafka-connect-init] ERROR creating connector ({post_status}): {post_body}", file=sys.stderr)
            sys.exit(1)
        print(f"[kafka-connect-init] Connector '{name}' created.")
    elif status == 200:
        cfg_status, current_config = http_json("GET", f"/connectors/{name}/config")
        if cfg_status != 200 or not isinstance(current_config, dict):
            print(f"[kafka-connect-init] ERROR reading current config ({cfg_status}): {current_config}", file=sys.stderr)
            sys.exit(1)
        changed = any(str(current_config.get(k)) != v for k, v in desired_config.items())
        if changed:
            print(f"[kafka-connect-init] Connector '{name}' config differs; updating via PUT /config...")
            put_status, put_body = http_json("PUT", f"/connectors/{name}/config", desired["config"])
            if put_status not in (200, 201):
                print(f"[kafka-connect-init] ERROR updating connector config ({put_status}): {put_body}", file=sys.stderr)
                sys.exit(1)
            print(f"[kafka-connect-init] Connector '{name}' config updated.")
        else:
            print(f"[kafka-connect-init] Connector '{name}' already exists with matching config.")
    else:
        print(f"[kafka-connect-init] ERROR checking connector '{name}': HTTP {status}", file=sys.stderr)
        sys.exit(1)

    deadline = time.time() + 45
    last_state = None
    while time.time() < deadline:
        st_code, st_body = http_json("GET", f"/connectors/{name}/status")
        if st_code == 200 and isinstance(st_body, dict):
            conn_state = st_body.get("connector", {}).get("state")
            tasks = st_body.get("tasks", [])
            last_state = st_body
            if conn_state == "FAILED":
                print(f"[kafka-connect-init] ERROR: Connector '{name}' FAILED: {json.dumps(st_body)}", file=sys.stderr)
                sys.exit(1)
            for t in tasks:
                if t.get("state") == "FAILED":
                    print(f"[kafka-connect-init] ERROR: Task {t.get('id')} FAILED: {t.get('trace')}", file=sys.stderr)
                    sys.exit(1)
            if conn_state == "RUNNING" and tasks and all(t.get("state") == "RUNNING" for t in tasks):
                print(f"[kafka-connect-init] Connector '{name}' and {len(tasks)} task(s) are RUNNING.")
                return
        time.sleep(2)

    print(f"[kafka-connect-init] ERROR: Timed out waiting for RUNNING state. Last status: {json.dumps(last_state)}", file=sys.stderr)
    sys.exit(1)


if __name__ == "__main__":
    main()
