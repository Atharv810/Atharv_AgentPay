#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"
mkdir -p /tmp/opencode

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Created .env from .env.example"
fi

set -a
# shellcheck disable=SC1091
source .env
set +a

RPC_URL="${RPC_URL:-http://127.0.0.1:8545}"

cleanup() {
  echo ""
  echo "Shutting down..."
  [ -n "${SERVER_PID:-}" ] && kill "$SERVER_PID" 2>/dev/null || true
  [ -n "${FRONTEND_PID:-}" ] && kill "$FRONTEND_PID" 2>/dev/null || true
  [ -n "${ANVIL_PID:-}" ] && kill "$ANVIL_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "==> Starting Anvil (local chain)..."
anvil --host 127.0.0.1 --port 8545 --block-time 1 > /tmp/opencode/anvil.log 2>&1 &
ANVIL_PID=$!

echo "==> Waiting for Anvil RPC..."
for i in $(seq 1 40); do
  if cast block-number --rpc-url "$RPC_URL" >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
  if [ "$i" -eq 40 ]; then
    echo "Anvil did not start. See /tmp/opencode/anvil.log"
    exit 1
  fi
done

echo "==> Installing dependencies (if needed)..."
[ -d server/node_modules ] || (cd server && npm install >/tmp/opencode/npm-server.log 2>&1)
[ -d agent/node_modules ] || (cd agent && npm install >/tmp/opencode/npm-agent.log 2>&1)
[ -d frontend/node_modules ] || (cd frontend && npm install >/tmp/opencode/npm-frontend.log 2>&1)

echo "==> Deploying contracts to local Anvil..."
forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC_URL" --broadcast > /tmp/opencode/deploy.log 2>&1

eval "$(python3 - <<'PY'
import json
run = json.load(open('broadcast/Deploy.s.sol/31337/run-latest.json'))
names = {'MockUSDC':'USDC_ADDRESS','Checkout':'CHECKOUT_ADDRESS','SpendingAccount':'SPENDING_ACCOUNT_ADDRESS'}
for tx in run.get('transactions', []):
    if tx.get('transactionType') == 'CREATE' and tx.get('contractName') in names:
        print(f"export {names[tx['contractName']]}={tx['contractAddress']}")
PY
)"

if [ -z "${USDC_ADDRESS:-}" ] || [ -z "${CHECKOUT_ADDRESS:-}" ] || [ -z "${SPENDING_ACCOUNT_ADDRESS:-}" ]; then
  echo "Failed to read deployed addresses from broadcast. See /tmp/opencode/deploy.log"
  exit 1
fi

echo "==> Deployed addresses"
echo "    USDC_ADDRESS=$USDC_ADDRESS"
echo "    CHECKOUT_ADDRESS=$CHECKOUT_ADDRESS"
echo "    SPENDING_ACCOUNT_ADDRESS=$SPENDING_ACCOUNT_ADDRESS"

echo "==> Starting merchant server (http://localhost:3001)..."
(
  cd "$ROOT/server"
  RPC_URL="$RPC_URL" \
  USDC_ADDRESS="$USDC_ADDRESS" \
  CHECKOUT_ADDRESS="$CHECKOUT_ADDRESS" \
  SPENDING_ACCOUNT_ADDRESS="$SPENDING_ACCOUNT_ADDRESS" \
  npm run start
) > /tmp/opencode/server.log 2>&1 &
SERVER_PID=$!

echo "==> Starting frontend (http://localhost:5173)..."
(
  cd "$ROOT/frontend"
  VITE_API_URL="${SERVER_URL:-http://localhost:3001}" VITE_CHAIN=local npm run dev -- --host 127.0.0.1 --port 5173
) > /tmp/opencode/frontend.log 2>&1 &
FRONTEND_PID=$!

echo ""
echo "AgentPay local market is running:"
echo "  Frontend: http://localhost:5173"
echo "  Server:   http://localhost:3001"
echo "  Anvil:    $RPC_URL"
echo ""
echo "Logs: /tmp/opencode/anvil.log /tmp/opencode/deploy.log /tmp/opencode/server.log /tmp/opencode/frontend.log"
echo "Press Ctrl+C to stop."

wait
