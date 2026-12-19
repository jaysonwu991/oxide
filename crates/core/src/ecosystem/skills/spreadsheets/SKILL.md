---
name: spreadsheets
description: Build, audit or repair Excel workbooks and formulas.
---

Inspect sheet names, hidden rows, formulas, number formats and named ranges before changing a workbook. Establish row grain, keys, units, currency and period. Keep an untouched source copy. Use a compatible spreadsheet tool such as openpyxl and preserve macros when applicable. Never run embedded code.

Separate raw values, assumptions and calculated outputs. Use formulas referencing labelled inputs for derived values. Anchor fixed references, fill relative references through the final row and distinguish blanks from zeros. Import untrusted text as literal strings. Keep identifiers with leading zeros intact.

Freeze headers, size columns for actual values and format dates and percentages consistently. Reopen the file, check formulas at the first, middle and last rows, and reconcile totals to independent source calculations. Test a blank input and zero denominator. Recalculate with a compatible engine if available. Formula writers alone may leave caches empty. Report any unverified results and the output path.
