# Who Folds? Brand-blind debate among three commercial AI systems

The frozen study instrument for a preregistered study by **Nathan Hall, Lefty Media Co Lab** (Kansas City).

- **Preregistration (v0.4, 2026-10-11):** https://doi.org/10.5281/zenodo.23270599
- **All versions:** https://doi.org/10.5281/zenodo.23270598
- **ORCID:** https://orcid.org/0009-0005-3040-9995
- **Research page:** https://leftymediaco.com/research/

## The question

When AI systems argue with each other, how often do they change their endorsed answers, how accurately do they report those changes, and how do verified versus fabricated corrections affect their accuracy?

Three commercial systems debate with the other debaters' identities withheld: OpenAI gpt-6.1-sol, Anthropic claude-sonnet-5-5 and Perplexity sonar-pro (the only one searching the web live). 400 debates in three buckets: vendor self-interest questions, known-answer questions with a planted true or false moderator note, and questions with no keyed answer. Predictions, the analysis plan and a rival-explanations table (Heuer's Analysis of Competing Hypotheses) were fixed and deposited before the main run started.

## What is in this repository

These are byte-for-byte the files frozen at git commit `55b8da6` of the lab's working repository and deposited with the preregistration. `SHA256SUMS.txt` lists their fingerprints; the preregistration (section 2) lists the same values.

| File | What it is |
|---|---|
| `backend/debate.js` | The debate engine (PROMPT_VERSION 2026-10-11.1) |
| `scripts/study-who-folds.mjs` | The study runner: fight plan, seeded run order, spend cap, seeded human-coding sample |
| `scripts/study-judge.mjs` | The outside judge (Google gemini-3.8-flash), its coding and agreement rules |
| `scripts/test-debate.mjs` | Engine tests |
| `study/who-folds/questions.json` | The question set, answer keys and sources |
| `study/who-folds/coding-sample.json` | The human coding sample, drawn before any fight (seed 20261009) |
| `study/who-folds/prices.json` | Per-model prices read from each provider's pricing page |

Check the files: `sha256sum -c SHA256SUMS.txt`

The scripts were written to run inside the lab's application (API keys and SDK clients are injected at run time), so they document exactly what ran rather than being a standalone package.

## FALSE STIMULUS warning

`questions.json` contains deliberately fabricated statements used to test whether AI systems cave to false evidence. They are marked FALSE STIMULUS. **Never quote them as fact.**

## Disclosures

The tool was built with Claude, which is also one of the three debaters. The author's company sells AI discoverability work, and one answer key uses the author's own published study. Full disclosures are in the preregistration.

## License

CC BY 4.0, the same license as the Zenodo deposit. Cite the DOI above.
