.PHONY: env up demo down logs test-unit test-web test-integration test-stress test-e2e test-all

# Creates .env and gives it a private JWT secret, unless it has one. The value that earlier releases published does not count.
env:
	@test -f .env || { (umask 077; cp .env.example .env); chmod 600 .env; echo "Created .env"; }
	@if ! grep -q '^JWT_SECRET=.' .env || grep -q '^JWT_SECRET=chaincore-v2-dev-jwt-secret-change-in-prod' .env; then \
	  sed -i.bak '/^JWT_SECRET=/d' .env && rm .env.bak && printf '\nJWT_SECRET=%s\n' "$$(openssl rand -hex 32)" >> .env && \
	  echo "Put a new private JWT_SECRET into .env"; fi

up: env
	docker compose up --build -d

# The same with demo data and one-click demo accounts.
demo: env
	DEMO=true docker compose up --build -d

down:
	docker compose down -v

logs:
	docker compose logs -f

test-unit:
	cd apps/api && npm run test:cov

test-web:
	cd apps/web && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm test && npm run typecheck && npm run build

test-integration:
	cd apps/api && KAFKAJS_NO_PARTITIONER_WARNING=1 npm run test:integration

test-stress:
	cd apps/api && KAFKAJS_NO_PARTITIONER_WARNING=1 npm run test:stress

test-e2e:
	cd apps/web && npx playwright test --reporter=list

test-all: test-unit test-web test-integration test-stress test-e2e
