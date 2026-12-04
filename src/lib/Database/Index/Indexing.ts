export const createIndexStatements: string[] = [
  "CREATE INDEX idx_cards_account_status ON cards (account_id, status)",
  "CREATE INDEX idx_cards_account_status_traded_at ON cards (account_id, status, traded_at)",
  "CREATE INDEX idx_cards_account_created_at ON cards (account_id, created_at)",

  "CREATE INDEX idx_buyers_account_created_at ON buyers (account_id, created_at)",

  "CREATE INDEX idx_orders_account_status_queue ON orders (account_id, status, queue_position)",
  "CREATE INDEX idx_orders_account_status_deleted ON orders (account_id, status, deleted)",
  "CREATE INDEX idx_orders_card_status_queue ON orders (card_id, status, queue_position)",
  "CREATE INDEX idx_orders_account_completed_at ON orders (account_id, completed_at)",
  "CREATE INDEX idx_orders_account_created_at ON orders (account_id, created_at)",
  "CREATE INDEX idx_orders_buyer_account_status_deleted ON orders (buyer_id, account_id, status, deleted)",
  "CREATE INDEX idx_orders_card_account_status ON orders (card_id, account_id, status)",

  "CREATE INDEX idx_audit_logs_created_at ON audit_logs (created_at)",
  "CREATE INDEX idx_audit_logs_account_created_at ON audit_logs (account_id, created_at)",
  "CREATE INDEX idx_audit_logs_user_created_at ON audit_logs (user_id, created_at)",
  "CREATE INDEX idx_audit_logs_account_action_created_at ON audit_logs (account_id, action, created_at)",
  "CREATE INDEX idx_audit_logs_account_entity_created_at ON audit_logs (account_id, entity_type, created_at)",
];

export const dropIndexStatements: string[] = [
  "DROP INDEX idx_cards_account_status ON cards",
  "DROP INDEX idx_cards_account_status_traded_at ON cards",
  "DROP INDEX idx_cards_account_created_at ON cards",

  "DROP INDEX idx_buyers_account_created_at ON buyers",

  "DROP INDEX idx_orders_account_status_queue ON orders",
  "DROP INDEX idx_orders_account_status_deleted ON orders",
  "DROP INDEX idx_orders_card_status_queue ON orders",
  "DROP INDEX idx_orders_account_completed_at ON orders",
  "DROP INDEX idx_orders_account_created_at ON orders",
  "DROP INDEX idx_orders_buyer_account_status_deleted ON orders",
  "DROP INDEX idx_orders_card_account_status ON orders",

  "DROP INDEX idx_audit_logs_created_at ON audit_logs",
  "DROP INDEX idx_audit_logs_account_created_at ON audit_logs",
  "DROP INDEX idx_audit_logs_user_created_at ON audit_logs",
  "DROP INDEX idx_audit_logs_account_action_created_at ON audit_logs",
  "DROP INDEX idx_audit_logs_account_entity_created_at ON audit_logs",
];
