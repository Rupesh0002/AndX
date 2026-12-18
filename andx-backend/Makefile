COMPOSE ?= docker compose
.PHONY: up seed test dsa load down reset seed-perf bench-dsa logs

up:          ## db + chain (anvil) + contract deploy + api + indexer. Idempotent, never resets data.
	$(COMPOSE) --profile build build tools
	$(COMPOSE) up -d --build --wait db chain
	$(COMPOSE) --profile seed run --rm seed           # deploys if needed -> /data/deployments.json (idempotent)
	$(COMPOSE) up -d --build --wait api indexer
	@echo "api http://127.0.0.1:8081/health   rpc http://127.0.0.1:8545   (frontend is a separate project)"

seed:
	$(COMPOSE) up -d --wait chain
	$(COMPOSE) --profile seed run --rm seed

test:        ## backend unit + Postgres + real-chain reorg + SIGKILL crash + DSA fixture. Non-zero on failure.
	$(COMPOSE) --profile build build tools
	$(COMPOSE) up -d --wait db
	$(COMPOSE) --profile test run --rm --build tests; rc=$$?; $(COMPOSE) --profile test rm -sf chain-test >/dev/null 2>&1; exit $$rc

dsa:         ## JSON-lines scheduler adapter (stdin -> stdout)
	@$(COMPOSE) run --rm -T --no-deps --entrypoint "" api npx --no-install tsx src/dsa/adapter.ts

bench-dsa:
	$(COMPOSE) run --rm --no-deps -v ./evidence:/app/evidence --entrypoint "" api node --expose-gc --import tsx src/dsa/bench.ts

seed-perf:   ## SYNTHETIC perf dataset (10,000 accounts / 100,000 events) in a SEPARATE db + volume
	$(COMPOSE) --profile perf up -d --wait db-perf
	$(COMPOSE) --profile perf run --rm seed-perf
	$(COMPOSE) --profile perf up -d --wait api-perf

PROFILE ?= baseline
load: seed-perf ## k6 read workload (PROFILE=baseline|arrival|arrival-capacity; full needs CONFIRM_FULL=1)
	@[ "$(PROFILE)" != "full" ] || [ "$(CONFIRM_FULL)" = "1" ] || { echo "PROFILE=full is the 10,000-VU ramp; re-run with CONFIRM_FULL=1"; exit 2; }
	$(COMPOSE) --profile perf run --rm load run -e ROLE=fullstack -e TARGET=http://api-perf:8080 -e PROFILE=$(PROFILE) \
	  --out json=/evidence/load/$(PROFILE).raw.json --summary-export=/evidence/load/$(PROFILE).summary.json /scripts/read-workload.js

down:        ## stop; named volumes are KEPT
	$(COMPOSE) --profile seed --profile test --profile perf --profile build down --remove-orphans

reset:       ## DESTROYS this project's volumes, then rebuilds
	$(COMPOSE) --profile seed --profile test --profile perf --profile build down -v --remove-orphans
	$(MAKE) up

logs:
	$(COMPOSE) logs -f --tail=100 api indexer chain
