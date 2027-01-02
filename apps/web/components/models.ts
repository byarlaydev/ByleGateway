export type App = {
  id: string;
  name: string;
  appRef?: string | null;
  key_prefix: string;
  key_claimable?: boolean;
  webhook_secret_claimable?: boolean;
  active: boolean;
  created_at: string;
  webhook_url?: string | null;
  payment_count?: string;
};
export type Payment = {
  id: string;
  app_id: string;
  app_name: string;
  order_id: string;
  amount: string;
  status: string;
  currency: string;
  description: string;
  created_at: string;
  qr?: string;
  checkout_url?: string | null;
  last_error?: string | null;
  checkout_expires_at?: string;
};

export type Report = {
  summary: { total: string; successful: string; volume: string; pending: string };
  total: number;
  activity: number[];
  mode: string;
  configured: boolean;
  apps: App[];
  payments: Payment[];
};
