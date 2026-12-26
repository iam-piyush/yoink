# Yoink — One-Command Build & Start (macOS / Linux)
# Windows users: run start.bat (no GNU Make required).

SHELL := /usr/bin/env bash
.DEFAULT_GOAL := help

ROOT_DIR := $(CURDIR)
BACKEND_DIR := $(ROOT_DIR)/apps/backend
EXT_DIR := $(ROOT_DIR)/apps/extension
WEB_DIR := $(ROOT_DIR)/apps/web
VENV_DIR := $(BACKEND_DIR)/.venv
VENV_PY := $(VENV_DIR)/bin/python
YOINK_BIN := $(VENV_DIR)/bin/yoink

UNAME_S := $(shell uname -s)
ifeq ($(UNAME_S),Darwin)
  OS_NAME := macos
else ifeq ($(UNAME_S),Linux)
  OS_NAME := linux
else
  OS_NAME := unknown
endif

.PHONY: help setup build start stop native-host doctor test clean

help:
	@echo "Yoink targets:"
	@echo "  make start                  Setup (if needed), build, and start backend + dashboard"
	@echo "  make setup                  Create venv and install backend, extension, and web deps"
	@echo "  make build                  Build Chrome extension (dist/) and Next.js dashboard"
	@echo "  make native-host EXT_ID=..  Register Chrome Native Messaging host (32-char a-p ID)"
	@echo "  make stop                   Stop background processes started by start.sh"
	@echo "  make doctor                 Run Yoink diagnostics"
	@echo "  make test                   Run backend, extension, and web typecheck/tests"
	@echo "  make clean                  Remove generated build outputs (.next, dist, dist-tests)"

setup:
	@if [ "$(OS_NAME)" = "unknown" ]; then \
		echo "ERROR: Unsupported OS '$(UNAME_S)'. On Windows, run start.bat."; \
		exit 1; \
	fi
	@"$(ROOT_DIR)/scripts/$(OS_NAME)/install.sh"
	@if [ ! -f "$(WEB_DIR)/.env.local" ]; then \
		umask 077; \
		printf '%s\n' \
			'NEXT_PUBLIC_YOINK_API_URL=http://127.0.0.1:47620' \
			'NEXT_PUBLIC_YOINK_WS_URL=ws://127.0.0.1:47620/api/v1/events' \
			'YOINK_AUTO_PAIR=true' \
			> "$(WEB_DIR)/.env.local"; \
		chmod 600 "$(WEB_DIR)/.env.local"; \
		echo "==> Created apps/web/.env.local (loopback auto-pair enabled)"; \
	fi

build:
	@cd "$(EXT_DIR)" && npm run build
	@cd "$(WEB_DIR)" && npm run build

native-host:
	@if [ -z "$(EXT_ID)" ]; then \
		echo "Usage: make native-host EXT_ID=<32-char-chrome-extension-id>"; \
		exit 1; \
	fi
	@if [ "$(OS_NAME)" = "unknown" ]; then \
		echo "ERROR: On Windows, run scripts\\windows\\install-native-host.ps1 -ExtensionId $(EXT_ID)"; \
		exit 1; \
	fi
	@"$(ROOT_DIR)/scripts/$(OS_NAME)/install-native-host.sh" "$(EXT_ID)"

start:
	@"$(ROOT_DIR)/start.sh" $(if $(EXT_ID),--ext-id "$(EXT_ID)",) $(if $(NO_OPEN),--no-open,) $(if $(REBUILD),--rebuild,)

stop:
	@"$(ROOT_DIR)/start.sh" --stop

doctor:
	@"$(YOINK_BIN)" doctor

test:
	@cd "$(BACKEND_DIR)" && .venv/bin/pytest
	@cd "$(EXT_DIR)" && npm run typecheck && npm test
	@cd "$(WEB_DIR)" && npm run typecheck

clean:
	@rm -rf "$(WEB_DIR)/.next" "$(EXT_DIR)/dist" "$(EXT_DIR)/dist-tests"
	@echo "Cleaned build artifacts."
