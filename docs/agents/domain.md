# Domain docs

This repo uses a single-context layout: `GLOSSARY.md` at the repo root and ADRs under `docs/adr/`.

## Before exploring

- Read `GLOSSARY.md` for the repo's domain vocabulary.
- Read the ADRs in `docs/adr/` that cover the area you're working in.

If either is missing, proceed silently. `/domain-modeling` creates these docs when terms or decisions are settled.

## Use domain terms and respect decisions

- Use glossary terms in issue titles, proposals, hypotheses, and test names. If a concept has no entry, check whether the repo already has a term for it before noting a gap for `/domain-modeling`.
- If a proposal contradicts an existing ADR, cite the ADR and explain why the decision is worth reopening.
