.PHONY: up down logs test-unit test-web test-integration test-stress test-e2e test-all

up:
	docker compose up --build -d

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
