---
name: spreadsheets
description: Build, audit or repair Excel workbooks, formulas, linked sheets and calculation models.
---

Inspect the workbook before editing. Locate input, calculation and output ranges, along with tables, named ranges, hidden sheets, external links and features the edit might affect. Record row grain, keys and units. Preserve identifiers as text and distinguish blank inputs from zero.

- **Build or repair:** reference labeled inputs from formulas and keep assumptions separate. Check anchored references, fill boundaries and totals ranges. Prefer table formulas when the existing model uses tables that grow. Write imported text as literal data. Use a compatible editor when macros, pivots or external links must survive. Preserve macro-enabled format when required and avoid running embedded code.
- **Audit:** trace representative outputs to inputs and compare formulas across adjacent rows and columns for broken patterns. Test the first, middle and final rows and a relevant edge case such as a blank input, zero denominator or newly added row. Reconcile at least one material total independently.
- **Verify calculation:** distinguish formula text from cached values. For example, openpyxl writes formulas without recalculating them. Use a compatible calculation engine for the final check when available, then reopen and verify both formulas and results. Report any values that remain unverified.

Return the workbook or audit findings with sheet and cell references. Identify material changes, reconciliation results and any calculation or compatibility gaps.
