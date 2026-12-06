# Monthly Sales Review — Executive Output Format

Keep the narrative concise and grounded strictly in tool output:

1. **Headline Metrics**: Month/period covered, total non-cancelled revenue (in the company's configured currency), order count, and comparison against the company's stated target data.
2. **Top Drivers**: Top 2-3 products and top 2-3 customers from `get_sales_summary`.
3. **High-Value Orders & Exceptions**: Any orders from `list_orders` exceeding `highValueThresholdCents`, plus any pending or cancelled orders needing attention.
4. **Next Actions & Sign-Off**: List 2-3 concrete actions and note the company's plain-data sign-off steps.
