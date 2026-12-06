.PHONY: install lint lint-fix test dev docker-build up down

install:
	pnpm install

lint:
	pnpm run lint

lint-fix:
	pnpm run lint:fix

test:
	pnpm test

dev:
	pnpm run dev

docker-build:
	docker compose build

up:
	docker compose up -d

down:
	docker compose down
