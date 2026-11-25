/** What one project spent in one month. */
export interface MonthlyCost {
  /** The month as YYYY-MM. */
  month: string;
  cost: number;
}

/** What one project spent, in one currency, over the months asked. */
export interface ProjectCost {
  /** The Google Cloud project id, or "(no project)" for costs that belong to none. */
  projectId: string;
  currency: string;
  total: number;
  /** Oldest month first. */
  months: MonthlyCost[];
}

/**
 * Where the costs come from. The board only needs "what did each project
 * cost over the last N months", so BigQuery, a CSV or another API can each
 * answer it without the route or the board knowing which one is in use.
 */
export interface BillingSource {
  /** The costs of the last `months` months, this one included; the biggest spender first. */
  costs(months: number): Promise<ProjectCost[]>;
}
