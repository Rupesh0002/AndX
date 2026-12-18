.PHONY: install dev build test e2e up down
install: ; npm ci
dev:     ; VITE_VAULT_ADDRESS=$(VAULT_ADDRESS) npm run dev        # http://127.0.0.1:5173/?demo=1  (VITE_ENABLE_DEMO_WALLET=1 or ?demo=1)
build:   ; npm run build
test:    ; npm test                                              # 18 tests: money, state machine, API client, components
e2e:     ; cd e2e && npm ci && npx playwright install chromium && WEB_URL=$(or $(WEB_URL),http://127.0.0.1:8080) node flow.spec.mjs
up:      ; docker compose up -d --build
down:    ; docker compose down
