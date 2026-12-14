---------------------------------------------------------------------------------
# Nx intro

## Overview
Nx is a monorepo build system. It has a number of features, but its principal use
case and the focus of this document is dependency modeling and output caching, 
for the purpose of improving development efficiency. Nx works on the basis of two 
main constructs: projects and targets. 
    Project: A single package with a package.json file
    Target: An executable operation with inputs and outputs
Nx commands accept these identifiers as arguments denoted with the -t and -p flags,
for targets and projects, respectively, ie. nx <command> -t <target> -p <project>. 
For example, `nx run -t build -p @cumulus/api` runs the build target on the 
@cumulus/api project. 

## Modeling the Dependency Graph

After a minimal default installtion of Nx (via `npx nx@22 init`) without any explicit configuration,
we can inspect what Nx is aware of and what else is needed in order to use Nx to orchestrate our tasks:
    1. Projects
        Nx detects projects by identifying package.json files within workspace directories:
        ```
        $ npx nx show projects | wc -l                    
        81
        ```
    2. Targets 
        Nx infers targets from the `scripts` block in a project's 
        package.json file.  we can inspect what Nx has infered as the `build` target from the @cumulus/api project:
        ```
         $ npx nx show target @cumulus/api:build
         Target: @cumulus/api:build
         Script: npm run tsc && node --max-old-space-size=4096 ../../node_modules/.bin/webpack
         Parallelism: true
         Continuous: false
         Cache: false
        ```
        Inspecting the project's package.json, we see the definition of scripts.build matches what Nx reports:
        ```
        $ jq '.scripts.build' packages/api/package.json    
        "npm run tsc && node --max-old-space-size=4096 ../../node_modules/.bin/webpack"
        ```
        Because all of our projects have a package.json defining the scripts we need, there is no further effort required for Nx to pick up our projects and targets.

    3. Target inputs 
    4. Target outputs



 
