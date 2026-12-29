/**
 * `node --test test/` entry point.
 *
 * Node 24 does not search a directory passed as a positional argument: it
 * resolves the path as a module (see the local run of `node --test test/`,
 * which loads `test/index.js`). This file exists only so the documented
 * acceptance command works; it adds no tests of its own.
 *
 * `test/real-omp.mjs` and `test/real-plugin.mjs` are deliberately not
 * imported: they run the real `omp-dev` / OMP and cost model calls, so they are
 * opt-in via `node test/real-omp.mjs` and `node test/real-plugin.mjs`.
 */
import './tool.test.js';
import './cleanup.test.js';
import './omp-dev.test.js';
