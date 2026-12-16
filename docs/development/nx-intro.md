# Nx intro

## Overview

Nx is a monorepo build system. It has a number of features, but its principal use case, and the focus of this document, is dependency modeling and output caching for the purpose of improving development efficiency.

## Summary

- Nx runs a project's targets as tasks and saves the results for reuse
- Projects and targets are identified by repo layout and `package.json` files
- Targets with dependencies require them to be specified in the target's `dependsOn` configuration block
- Inputs dictate which files invalidate a cached output and should be scoped accordingly
- Caching requires a target to be configured with `"cache": true`

## Concepts

A minimal default installation of Nx (via `npx nx@22 init`) without any explicit configuration is used to illustrate the following Nx concepts, showing what is available out of the box.

### Project

A directory that Nx tracks as a node in the project graph, optionally defining targets.

Nx detects projects by identifying `package.json` files within workspace directories:

```console
$ npx nx show projects | wc -l
81
```

### Target

A named action defined on a project, optionally defining inputs and outputs.

Nx infers targets from the `scripts` block in a project's `package.json` file. We can inspect what Nx has inferred as the `build` target from the `@cumulus/api` project:

```console
$ npx nx show target @cumulus/api:build
Target: @cumulus/api:build
Script: npm run tsc && node --max-old-space-size=4096 ../../node_modules/.bin/webpack
Parallelism: true
Continuous: false
Cache: false
```

Inspecting the project's `package.json`, we see that the definition of `scripts.build` matches what Nx reports:

```console
$ jq '.scripts.build' packages/api/package.json
"npm run tsc && node --max-old-space-size=4096 ../../node_modules/.bin/webpack"
```

Because all of our projects have a `package.json` defining the scripts we need, no further effort is required for Nx to pick up our projects and targets.

### Inputs

The set of files, environment variables, runtimes, and packages a target requires, determining the cache key of a task's result.

```console
$ npx nx show target inputs @cumulus/api:build
Inputs for @cumulus/api:build

External dependencies:
  AllExternalDependencies

Environment variables:
  NX_CLOUD_ENCRYPTION_KEY

Files (1002):
  .gitignore
  nx.json
  packages/api-client/.gitignore
  packages/api-client/.npmignore
  packages/api-client/.nycrc.json
  packages/api-client/README.md
  ... (truncated)
```

> **Warning:** Because no inputs have been specified for the `build` target of the `@cumulus/api` project, by default Nx will include every file in the project and its dependencies. This is undesirable because changing an unrelated file such as the README would invalidate any cached result, despite the change not actually influencing that result, limiting Nx's efficacy overall.

To improve cache coherence, specify which files a target needs:

```json
{
  "namedInputs": {
    "source": [
      "{projectRoot}/**/*",
      "!{projectRoot}/**/*.md",
      "!{projectRoot}/tests/**/*"
    ]
  },
  "targetDefaults": {
    "build": {
      "inputs": ["source", "^source"]
    }
  }
}
```

Here the named input `source` consists of all files except those with a `.md` extension or those in a directory named `tests`. "source" applies it to this project, and "^source" (the caret means "this project's dependencies") applies it to the projects it depends on..
Note that configuration in targetDefaults applies to every project that has the specified target, so care should be taken to ensure configuration here is generic enough to work with all projects that include the target. For configuring a target on a single or subset of projects,
the desired projects can be configured in their package.json, using plugins, or selected by tags. Configuration scope and priority is detailed [here](https://nx.dev/docs/getting-started/tutorials/reducing-configuration-boilerplate#how-the-configuration-cascade-works)


More info: [Configuring inputs](https://nx.dev/docs/kb/configure-inputs)

### Outputs

The set of paths to which a task produces results, which optionally can be cached and reused.

```console
$ npx nx show target outputs @cumulus/api:build
Output paths for @cumulus/api:build

Configured outputs:
  dist/packages/api
  packages/api/dist
  packages/api/build
  packages/api/public

Resolved outputs:
  packages/api/dist
```

### Task

A specific execution of a project's target whose result can optionally be cached.

Nx commands accept targets and projects as arguments, denoted with the `-t` and `-p` flags respectively: `nx <command> -t <target> -p <project>`. For example, `nx run -t build -p @cumulus/api` runs the `build` target on the `@cumulus/api` project.

### Affected

`nx affected` resolves which projects are affected by any changes relative to the `defaultBase` branch configured in `nx.json`. This is useful for skipping work on unchanged projects. For example, running unit tests for only the affected projects can be achieved with:

```bash
npx nx affected -t test
```

## Modeling dependencies

Because Nx has identified our projects and targets, we can run the `build` target for the `@cumulus/api` project:

```console
$ npx nx run -t build -p @cumulus/api
> nx run @cumulus/api:build
> npm run build

> @cumulus/api@22.5.1 build
> npm run tsc && node --max-old-space-size=4096 ../../node_modules/.bin/webpack

> @cumulus/api@22.5.1 tsc
> ../../node_modules/.bin/tsc

src/lib/granule-delete.ts:4:32 - error TS2307: Cannot find module '@cumulus/aws-client/S3' or its corresponding type declarations.

4 import { deleteS3Object } from '@cumulus/aws-client/S3';
                                 ~~~~~~~~~~~~~~~~~~~~~~~~
... (verbose repeated error log truncated) ...


Found 6 errors in 2 files.

Errors  Files
     4  src/lib/granule-delete.ts:4
     2  ts-lambdas/archive-records.ts:5
 NX   Ran target build for project @cumulus/api (3s)

   ✖  1/1 failed
   ✔  0/1 succeeded [0 read from cache]
```

The task failed because the TypeScript compiler did not find the compiled packages that the `@cumulus/api` project imports. Although Nx understands the project's dependencies as denoted in the `dependencies` block of `packages/api/package.json`, we need to indicate to Nx that the `build` target requires these dependencies to be built. To do so, we can add the following to `nx.json`:

```json
{
  "targetDefaults": {
    "build": {
      "dependsOn": ["^build"]
    }
  }
}
```

Here we denote that the `build` target depends on the `build` target having been run for this project's dependencies. Specifically:

- `targetDefaults` globally defines the default behavior of a named target, in this case `build`
- `dependsOn` defines a target's prerequisites
- The caret (`^`) prefix means "this project's dependencies", indicating to Nx to recursively traverse the dependency graph

When we repeat the `build` target for `@cumulus/api` with this in place, Nx follows the dependencies and builds each before `@cumulus/api`:

```console
$ npx nx run -t build -p @cumulus/api
> nx run @cumulus/logger:build
> npm run build

> @cumulus/logger@22.5.1 build
> npm run tsc

> @cumulus/logger@22.5.1 tsc
> ../../node_modules/.bin/tsc


> nx run @cumulus/errors:build

(... repeated logs omitted)

> nx run @cumulus/api:build
> npm run build

> @cumulus/api@22.5.1 build
> npm run tsc && node --max-old-space-size=4096 ../../node_modules/.bin/webpack

> @cumulus/api@22.5.1 tsc
> ../../node_modules/.bin/tsc

 NX   Successfully ran target build for project @cumulus/api and 18 tasks it depends on (28s)
```

## Reference

- [Complete `nx.json` reference with all available options](https://nx.dev/docs/reference/nx-json)
- [Target configuration scope and priority](https://nx.dev/docs/getting-started/tutorials/reducing-configuration-boilerplate#how-the-configuration-cascade-works)
- [Configuring inputs](https://nx.dev/docs/kb/configure-inputs)
