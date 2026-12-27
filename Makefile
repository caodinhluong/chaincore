.PHONY: env up demo admin down logs test-unit test-web test-integration test-stress test-e2e test-all

# Creates .env and fills in the private values that are missing. The JWT secret of earlier releases was public, so it is replaced.
env:
	@test -f .env || { (umask 077; cp .env.example .env); chmod 600 .env; echo "Created .env"; }
	@if grep -q '^JWT_SECRET=chaincore-v2-dev-jwt-secret-change-in-prod' .env; then sed -i.bak '/^JWT_SECRET=/d' .env && rm .env.bak; fi
	@for name in JWT_SECRET APP_DB_PASSWORD; do \
	  if ! grep -q "^$$name=." .env; then \
	    sed -i.bak "/^$$name=/d" .env && rm .env.bak && printf '\n%s=%s\n' "$$name" "$$(openssl rand -hex 32)" >> .env && \
	    echo "Put a new private $$name into .env"; fi; done

up: env
	docker compose up --build -d

# The same with demo data and one-click demo accounts.
demo: env
	DEMO=true docker compose up --build -d

# The first HQ account, or a new password for one that is locked out: make admin EMAIL=you@example.com
admin: env
	@docker compose run --rm migrate node dist/create-admin.js "$(EMAIL)"

down:
	docker compose down -v

logs:
	docker compose logs -f

test-unit:
	cd apps/api && npm run test:cov

test-web:
	cd apps/web && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm test && npm run typecheck && npm run build

# The suites create databases of their own next to the one of the stack. The role is shared, so they need its password.
setting = $$(sed -n 's/^$(1)=//p' .env | tail -n 1 | grep . || echo "$(2)")
TEST_ENV = at="127.0.0.1:$(call setting,POSTGRES_PORT,5442)/$(call setting,POSTGRES_DB,chaincore)"; \
  export ADMIN_DATABASE_URL="postgresql://$(call setting,POSTGRES_USER,chaincore):$(call setting,POSTGRES_PASSWORD,chaincore_dev)@$$at" \
    APP_DATABASE_URL="postgresql://chaincore_app:$(call setting,APP_DB_PASSWORD,)@$$at" \
    KAFKA_BROKERS="127.0.0.1:$(call setting,REDPANDA_EXTERNAL_PORT,19092)"

test-integration: env
	@$(TEST_ENV); cd apps/api && KAFKAJS_NO_PARTITIONER_WARNING=1 npm run test:integration

test-stress: env
	@$(TEST_ENV); cd apps/api && KAFKAJS_NO_PARTITIONER_WARNING=1 npm run test:stress

test-e2e:
	cd apps/web && npx playwright test --reporter=list

test-all: test-unit test-web test-integration test-stress test-e2e
