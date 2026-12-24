-- Tomato Live schema. Safety rules live here as constraints, so application bugs
-- cannot create a double assignment or an over-capacity rider.

CREATE TYPE user_role AS ENUM ('customer', 'restaurant', 'rider', 'admin');
CREATE TYPE order_status AS ENUM ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED');
CREATE TYPE payment_status AS ENUM ('PENDING', 'PAID', 'FAILED', 'AMOUNT_MISMATCH', 'REFUND_REQUIRED');
CREATE TYPE dispatch_status AS ENUM ('NOT_STARTED', 'UNASSIGNED', 'OFFERED', 'ASSIGNED', 'STALLED');
CREATE TYPE offer_status AS ENUM ('PENDING', 'ACCEPTED', 'EXPIRED', 'REJECTED', 'CANCELLED');
CREATE TYPE rider_status AS ENUM ('ONLINE', 'OFFLINE', 'SUSPENDED');

CREATE TABLE users (
  id            uuid PRIMARY KEY,
  role          user_role NOT NULL,
  email         text UNIQUE,
  password_hash text,
  name          text NOT NULL DEFAULT '',
  token_version integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  id               uuid PRIMARY KEY,
  user_id          uuid NOT NULL REFERENCES users(id),
  name             text NOT NULL,
  lat              double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng              double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  avg_prep_seconds integer NOT NULL DEFAULT 900 CHECK (avg_prep_seconds BETWEEN 60 AND 7200),
  is_open          boolean NOT NULL DEFAULT true,
  menu             jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE customers (
  id          uuid PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id),
  name        text NOT NULL DEFAULT '',
  default_lat double precision CHECK (default_lat BETWEEN -90 AND 90),
  default_lng double precision CHECK (default_lng BETWEEN -180 AND 180),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE riders (
  id            uuid PRIMARY KEY,
  user_id       uuid NOT NULL REFERENCES users(id),
  name          text NOT NULL DEFAULT '',
  capacity      integer NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active_orders integer NOT NULL DEFAULT 0,
  status        rider_status NOT NULL DEFAULT 'OFFLINE',
  last_seen_at  timestamptz,
  last_lat      double precision,
  last_lng      double precision,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT riders_capacity_respected CHECK (active_orders >= 0 AND active_orders <= capacity)
);

CREATE TABLE orders (
  id                uuid PRIMARY KEY,
  customer_id       uuid NOT NULL REFERENCES customers(id),
  restaurant_id     uuid NOT NULL REFERENCES restaurants(id),
  status            order_status NOT NULL DEFAULT 'PLACED',
  payment_status    payment_status NOT NULL DEFAULT 'PENDING',
  refund_required   boolean NOT NULL DEFAULT false,
  total             numeric(12, 2) NOT NULL CHECK (total >= 0),
  currency          text NOT NULL DEFAULT 'INR',
  items             jsonb NOT NULL DEFAULT '[]',
  notes             text,
  pickup_lat        double precision NOT NULL,
  pickup_lng        double precision NOT NULL,
  drop_lat          double precision NOT NULL CHECK (drop_lat BETWEEN -90 AND 90),
  drop_lng          double precision NOT NULL CHECK (drop_lng BETWEEN -180 AND 180),
  rider_id          uuid REFERENCES riders(id),
  batch_id          uuid,
  dispatch_status   dispatch_status NOT NULL DEFAULT 'NOT_STARTED',
  dispatch_attempts integer NOT NULL DEFAULT 0,
  next_dispatch_at  timestamptz,
  prep_seconds      integer NOT NULL DEFAULT 900,
  promised_at       timestamptz,
  cancel_reason     text,
  version           integer NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  accepted_at       timestamptz,
  ready_at          timestamptz,
  assigned_at       timestamptz,
  picked_up_at      timestamptz,
  delivered_at      timestamptz,
  cancelled_at      timestamptz,
  CONSTRAINT orders_rider_required_after_pickup CHECK (status NOT IN ('PICKED_UP', 'DELIVERED') OR rider_id IS NOT NULL)
);
CREATE INDEX orders_customer_idx ON orders (customer_id, created_at DESC);
CREATE INDEX orders_restaurant_idx ON orders (restaurant_id, created_at DESC);
CREATE INDEX orders_rider_open_idx ON orders (rider_id) WHERE status IN ('READY', 'PICKED_UP');
CREATE INDEX orders_ready_unassigned_idx ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX orders_open_idx ON orders (status) WHERE status NOT IN ('DELIVERED', 'CANCELLED');

CREATE TABLE order_events (
  id          bigserial PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id),
  type        text NOT NULL,
  from_status order_status,
  to_status   order_status,
  actor_role  text,
  actor_id    text,
  data        jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order_idx ON order_events (order_id, id);

CREATE TABLE idempotency_keys (
  customer_id   uuid NOT NULL,
  key           text NOT NULL,
  request_hash  text NOT NULL,
  order_id      uuid,
  response_code integer,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, key)
);
CREATE INDEX idempotency_keys_created_idx ON idempotency_keys (created_at);

CREATE TABLE offers (
  id           uuid PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES orders(id),
  rider_id     uuid NOT NULL REFERENCES riders(id),
  status       offer_status NOT NULL DEFAULT 'PENDING',
  attempt_no   integer NOT NULL DEFAULT 1,
  batch_with   uuid,
  surge_factor numeric(4, 2) NOT NULL DEFAULT 1,
  distance_m   integer,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
-- At most one live offer per order, one accepted offer per order, one live offer per rider.
CREATE UNIQUE INDEX offers_one_pending_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX offers_one_accepted_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE UNIQUE INDEX offers_one_pending_per_rider ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX offers_order_idx ON offers (order_id, created_at);
CREATE INDEX offers_pending_expiry_idx ON offers (expires_at) WHERE status = 'PENDING';

CREATE TABLE payments (
  id                uuid PRIMARY KEY,
  order_id          uuid NOT NULL REFERENCES orders(id),
  provider_event_id text NOT NULL UNIQUE,
  type              text NOT NULL,
  amount            numeric(12, 2),
  status            text NOT NULL,
  raw               jsonb NOT NULL,
  received_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_order_idx ON payments (order_id);

CREATE TABLE webhook_events (
  event_id    text PRIMARY KEY,
  body_sha256 text NOT NULL,
  signature_t bigint NOT NULL,
  type        text NOT NULL,
  outcome     text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE outbox (
  id           bigserial PRIMARY KEY,
  topic        text NOT NULL,
  key          text,
  payload      jsonb NOT NULL DEFAULT '{}',
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
CREATE INDEX outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL;

CREATE TABLE rider_location_history (
  rider_id uuid NOT NULL,
  ts       timestamptz NOT NULL,
  lat      double precision NOT NULL,
  lng      double precision NOT NULL,
  speed    real,
  heading  real
) PARTITION BY RANGE (ts);
CREATE TABLE rider_location_history_default PARTITION OF rider_location_history DEFAULT;
CREATE INDEX rider_location_history_rider_ts_idx ON rider_location_history (rider_id, ts);

CREATE TABLE delay_classifications (
  order_id        uuid PRIMARY KEY REFERENCES orders(id),
  is_late         boolean NOT NULL,
  late_by_seconds integer NOT NULL,
  primary_reason  text,
  reasons         jsonb NOT NULL DEFAULT '[]',
  evidence        jsonb NOT NULL DEFAULT '{}',
  suggested_action text,
  computed_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE support_logs (
  id            uuid PRIMARY KEY,
  user_id       uuid,
  order_id      uuid,
  question      text NOT NULL,
  intent        text,
  tool_calls    jsonb NOT NULL DEFAULT '[]',
  answer        text NOT NULL,
  verified      boolean NOT NULL,
  fallback_used boolean NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
