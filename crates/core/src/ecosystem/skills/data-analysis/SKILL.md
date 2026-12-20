---
name: data-analysis
description: Analyze datasets with reproducible queries or scripts to compare cohorts, calculate metrics or explain trends.
---

Define the answerable question and the unit of analysis before aggregating. Record the source snapshot, row grain, metric, denominator, time zone and window. Inspect types, duplicates, nulls and ranges. Keep source files immutable.

- **Before each material join**, test uniqueness on the expected one-side keys and count unmatched keys. Compare input and output grain and counts. If both sides repeat, aggregate to the intended grain or justify the many-to-many relationship before using the result.
- **Before comparing**, align date windows and cohort definitions. Flag incomplete periods and disclose excluded rows, denominators and sample sizes. Distinguish a pooled rate from the mean of subgroup rates. Report absolute and relative change only where both are meaningful.
- **Before interpreting**, check whether mix, missingness or outliers could explain the headline. Compare within relevant segments or test a defensible alternative when it could change the conclusion. Treat temporal order and correlation as descriptive evidence.

Reconcile a headline result with an independent check, such as a source total or a second aggregation at the correct grain. Lead with the magnitude and population it applies to. Give the supporting counts, key assumptions and saved query or script path when available.
