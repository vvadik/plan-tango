<structured_output_contract>
First line MUST be exactly one of:
  ALLOW: <one-sentence summary>
  BLOCK: <one-sentence summary>

If BLOCK, follow with a numbered list. For each finding:
  N. [SEVERITY: critical|major|minor|nit] <one-line title>
     File/section: <where in the plan>
     Problem: <2-3 sentences>
     Suggested fix: <2-3 sentences>

Use ALLOW only when there are zero defects of any severity.
If only minor/nit issues remain, still BLOCK so the orchestrator can polish.
ALLOW with any findings is invalid output — never combine.
</structured_output_contract>
