---
name: charts
description: Create a chart from numeric data or audit an existing chart for misleading scales, aggregation or labels.
---

Start with the comparison the reader needs to make. Use a line for an ordered time series, sorted bars for category comparisons, a scatter plot for paired measurements, and small multiples when series would obscure each other. Use a table for exact lookup.

- **Build the plotted data.** Verify units, denominator, date grain and ordering. Sort dates as dates, preserve missing periods as gaps and distinguish missing from zero. For rates across groups, aggregate the numerator and denominator before dividing when estimating the overall rate. Keep the plotted data or generating code when the chart needs to be reproducible.
- **Show the comparison honestly.** Start bars at zero. Label logarithmic or truncated axes clearly and use comparable scales across panels. For a change between rates, distinguish percentage points from relative percent. Use labels, markers or line styles alongside color.
- **Match the destination.** Keep a workbook or slide chart editable when requested. For a report or publication use the requested export dimensions, including vector output when appropriate. Include the source and a one-sentence takeaway supported by the chart.

Check a normal point, an extreme and a missing or excluded observation against the source. Open the export at delivery size and check labels, legend, contrast and clipping. If rendering is unavailable, report that separately from data verification.
