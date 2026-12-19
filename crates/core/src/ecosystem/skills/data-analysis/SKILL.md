---
name: data-analysis
description: Analyze datasets, compare cohorts and explain trends.
---

Define the question, metric, denominator, time zone and comparison period. Inspect the schema and a sample before computing. Record source versions, row count, unique keys, missing values and outliers. Keep source files immutable.

Use a reproducible query or script. Check key cardinality before joins and compare counts afterward. Document exclusions. Compute rates from summed numerators and denominators where appropriate. Compare like periods, flag incomplete windows and show sample sizes. Separate observed changes from proposed causes.

Reconcile a key aggregate independently and check whether the conclusion changes under a reasonable alternate treatment of missing values or outliers. Lead with the answer and magnitude, then provide a compact evidence table, limitations and the query or script path when saved.
