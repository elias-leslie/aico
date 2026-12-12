// Source installers run outside the package workspaces.
import { defineConfig } from 'vitest/config'

export default defineConfig({ test: { include: ['scripts/*.test.mjs'] } })
