# Contributing

Thank you for helping. StellarOS is a small project, so a focused pull request with tests is the best way to start.

## Set up

Node 22 is required.

```
npm ci
npm run check        # typecheck and every unit and property test; must pass with nothing skipped
npm run build        # the public Explainer page
```

`AGENTS.md` lists the layout, the rules and starter tasks; it is written for people and coding agents alike.

## How we work

- Branch from `full-orbit` (during the hackathon) or `main`, named `<area>/<topic>`, and open a pull request. CI runs the same checks. A maintainer merges.
- One topic per pull request. Write the test first; never weaken or skip a test to make a change pass.
- Money is never a JavaScript `number`: use the `money` package (bigint and decimal strings).
- Changes to the signing page, key registration, vault rules or login need a maintainer's design review first: open an issue.
- If an AI model wrote the code, say so in the pull request and name the model.

## License

By contributing you agree that your contribution is licensed under the Apache License 2.0, like the rest of the project.
