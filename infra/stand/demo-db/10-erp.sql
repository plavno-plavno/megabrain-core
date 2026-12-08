-- Демо-база ERP для подключения «База данных» (MCP Toolbox for Databases). Только локальный стенд.
CREATE SCHEMA erp;

CREATE TABLE erp.warehouses (code text PRIMARY KEY, name text NOT NULL, city text NOT NULL);
CREATE TABLE erp.products (
  sku text PRIMARY KEY, name text NOT NULL, unit text NOT NULL DEFAULT 'шт', price numeric(12,2) NOT NULL CHECK (price >= 0)
);
CREATE TABLE erp.stock (
  sku text REFERENCES erp.products, warehouse text REFERENCES erp.warehouses, qty integer NOT NULL CHECK (qty >= 0),
  PRIMARY KEY (sku, warehouse)
);
CREATE TABLE erp.customers (id serial PRIMARY KEY, name text NOT NULL, inn text UNIQUE, city text NOT NULL);
CREATE TABLE erp.orders (
  id serial PRIMARY KEY, customer_id integer NOT NULL REFERENCES erp.customers, status text NOT NULL DEFAULT 'new'
    CHECK (status IN ('new','confirmed','shipped','cancelled')),
  total numeric(14,2) NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE erp.order_lines (
  order_id integer REFERENCES erp.orders ON DELETE CASCADE, sku text REFERENCES erp.products,
  qty integer NOT NULL CHECK (qty > 0), price numeric(12,2) NOT NULL, PRIMARY KEY (order_id, sku)
);

INSERT INTO erp.warehouses VALUES ('MSK', 'Склад Москва', 'Москва'), ('SPB', 'Склад Санкт-Петербург', 'Санкт-Петербург'), ('EKB', 'Склад Екатеринбург', 'Екатеринбург');
INSERT INTO erp.products VALUES
  ('P-1001', 'Ноутбук Vector 14', 'шт', 89990), ('P-1002', 'Монитор Lumen 27"', 'шт', 27990),
  ('P-1003', 'Клавиатура Keyline', 'шт', 4490), ('P-1004', 'Мышь Glide', 'шт', 1990),
  ('P-1005', 'Док-станция Hub 12', 'шт', 12490), ('P-1006', 'Кабель USB-C 2 м', 'шт', 790),
  ('P-1007', 'Гарнитура Voice Pro', 'шт', 6990), ('P-1008', 'Бумага А4, 500 л.', 'пачка', 449);
INSERT INTO erp.stock VALUES
  ('P-1001','MSK',42),('P-1001','SPB',15),('P-1001','EKB',0),('P-1002','MSK',30),('P-1002','SPB',22),('P-1002','EKB',8),
  ('P-1003','MSK',120),('P-1003','SPB',64),('P-1004','MSK',210),('P-1004','SPB',95),('P-1004','EKB',40),
  ('P-1005','MSK',12),('P-1006','MSK',500),('P-1006','EKB',150),('P-1007','SPB',18),('P-1008','MSK',800),('P-1008','SPB',350),('P-1008','EKB',120);
INSERT INTO erp.customers (name, inn, city) VALUES
  ('ООО «Ромашка»', '7701234567', 'Москва'), ('АО «Северный ветер»', '7801234560', 'Санкт-Петербург'),
  ('ИП Смирнова А. В.', '6601234561', 'Екатеринбург'), ('ООО «Техноград»', '7709876543', 'Москва');
INSERT INTO erp.orders (customer_id, status, total, created_at) VALUES
  (1, 'shipped', 235960, now() - interval '20 days'), (2, 'confirmed', 55980, now() - interval '6 days'),
  (1, 'new', 13280, now() - interval '1 day'), (3, 'shipped', 8980, now() - interval '12 days'), (4, 'cancelled', 89990, now() - interval '3 days');
INSERT INTO erp.order_lines VALUES
  (1,'P-1001',2,89990),(1,'P-1002',2,27990),(2,'P-1002',2,27990),(3,'P-1005',1,12490),(3,'P-1006',1,790),
  (4,'P-1003',2,4490),(5,'P-1001',1,89990);
