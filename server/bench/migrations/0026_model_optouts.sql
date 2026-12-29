-- phase: expand
-- Model opt-outs from every Bench board (item 73 policy: opt-outs respected). A model listed here
-- appears on no board, ratings list or open dataset, whatever its votes; its entries stay published.
CREATE TABLE IF NOT EXISTS bench_model_optouts (
    model      text COLLATE "C" PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now()
);
