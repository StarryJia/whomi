# Personalysis provenance

Personalysis 0.4.0 is bundled from commit `448dd8c695332f9464cdd2ba66ee6b4cd19170f8`. [Upstream repository at this commit](https://github.com/StarryJia/personalysis-skill/tree/448dd8c695332f9464cdd2ba66ee6b4cd19170f8)

Copyright (c) 2026 StarryJia. Distributed under the [MIT license](LICENSE).

`SKILL.md` and `LICENSE` are verbatim upstream files. Their SHA-256 checksums use LF-normalized UTF-8 text including the final newline. The body removes the frontmatter with `/^---\n[\s\S]*?\n---\n+/` and trims surrounding whitespace. Each slice joins the trimmed core and its trimmed task section, including its heading, with two newlines.

| Resource | Git blob | LF SHA-256 |
|---|---|---|
| SKILL.md | 4252f64cdd0c58ff6de2881006f6d3feefbc642e | b91b7bea113be11e76b8f8889356cb2961c0584df7af3c17006d424a2b4c414e |
| Trimmed body | Derived from SKILL.md | 2a8c2d78888f3c97379349e3fa8ff42c3747cfd064d471e8b2db2150ae5a946e |
| Core + Task: Material analysis | Derived from SKILL.md | 4304c91d880e8ceed52af20551487bf9ab0784e2e8d2892f7718850112f38379 |
| Core + Task: Interactive dialogue | Derived from SKILL.md | e92d058369d5627c19bf00319e5ce71ca302f4afe7deb98236d6fc6406bba487 |
| LICENSE | 361bb3c7123dc5fe5873dc9a221ae86bb7b55ccf | f13c7b1dffaf2e151e3ee52ec20727782076b49f8644062421fbc00b6b284454 |

The loader verifies the pinned manifest, source, body, final two level-two headings and both task slices. Insight requests receive the material analysis slice. Dialogue requests receive the interactive dialogue slice. Whomi supplies the task, authorization, report format and storage boundaries through its host adapter.

The core describes how to use the methodology when local references are unavailable. Whomi bundles only the skill and license from upstream and loads the methodology locally.
