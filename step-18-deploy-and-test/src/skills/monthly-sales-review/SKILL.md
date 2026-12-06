---
name: monthly-sales-review
description: Prepare a structured Stockroom monthly sales review for the signed-in company using Neon sales tools, MCP Apps widgets, and the company's playbook. Use when the user asks for a monthly sales review, revenue breakdown, executive sales check-in, or month-over-month comparison.
---

# Monthly Sales Review Playbook

Follow this procedure whenever preparing a monthly sales review for the signed-in Stockroom company. All data stays strictly inside the caller's verified company workspace.

## Workflow Steps

1. **Load company context first**
   - Read `skill://company-playbook/SKILL.md` (if available and approved) to inspect this company's plain-data sales targets, product terms, and sign-off rules.
   - Call `get_company_settings` to verify the company's currency, fiscal year start month, and high-value order alert threshold.

2. **Pull aggregated totals (never calculate sums by hand)**
   - Call `get_sales_summary` with `groupBy: "month"` (and optional `fromDate` / `toDate` bounds) to render the revenue trend chart and retrieve exact revenue totals and order counts.
   - Optionally call `get_sales_summary` with `groupBy: "product"` or `groupBy: "customer"` to highlight top revenue drivers.

3. **Inspect concrete orders in the Orders Table widget**
   - Call `list_orders` filtered to the target date window (`fromDate`, `toDate`) to show individual order rows inline and spot high-value orders exceeding the company threshold.

4. **Check policy rules when relevant**
   - If discounts, credit holds, or returns affect orders in the review period, call `search_sales_policy` and cite exact `documentId#L<line>` sources.

5. **Write the executive review**
   - Read `skill://monthly-sales-review/references/REPORT-FORMAT.md` for the concise summary structure, then write the summary using exact server-returned figures and conclude with sign-off steps noted from the company playbook.
