-- Every name and number here is made up.
SET NAMES utf8mb4;
CREATE DATABASE shop; USE shop;
SET SESSION cte_max_recursion_depth = 5000;
CREATE TABLE customers (id BIGINT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(80) NOT NULL, email VARCHAR(120) NOT NULL UNIQUE, city VARCHAR(60), plan VARCHAR(20) NOT NULL DEFAULT 'free', created_at DATETIME NOT NULL) AUTO_INCREMENT = 1001;
CREATE TABLE products (id BIGINT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(80) NOT NULL, category VARCHAR(30) NOT NULL, price DECIMAL(8,2) NOT NULL, stock INT NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'active') AUTO_INCREMENT = 501;
CREATE TABLE orders (id BIGINT PRIMARY KEY AUTO_INCREMENT, customer_id BIGINT NOT NULL, status VARCHAR(20) NOT NULL, total DECIMAL(9,2) NOT NULL, items INT NOT NULL, note VARCHAR(200), created_at DATETIME NOT NULL, KEY (status), FOREIGN KEY (customer_id) REFERENCES customers(id)) AUTO_INCREMENT = 48201;
CREATE TABLE order_items (id BIGINT PRIMARY KEY AUTO_INCREMENT, order_id BIGINT NOT NULL, product_id BIGINT NOT NULL, quantity INT NOT NULL, price DECIMAL(8,2) NOT NULL, FOREIGN KEY (order_id) REFERENCES orders(id), FOREIGN KEY (product_id) REFERENCES products(id)) AUTO_INCREMENT = 910001;
CREATE TABLE order_payments (id BIGINT PRIMARY KEY AUTO_INCREMENT, order_id BIGINT NOT NULL, method VARCHAR(20) NOT NULL, status VARCHAR(20) NOT NULL, amount DECIMAL(9,2) NOT NULL, paid_at DATETIME, FOREIGN KEY (order_id) REFERENCES orders(id)) AUTO_INCREMENT = 620001;
CREATE TABLE order_shipments (id BIGINT PRIMARY KEY AUTO_INCREMENT, order_id BIGINT NOT NULL, carrier VARCHAR(30) NOT NULL, status VARCHAR(20) NOT NULL, FOREIGN KEY (order_id) REFERENCES orders(id)) AUTO_INCREMENT = 730001;
CREATE TABLE reviews (id BIGINT PRIMARY KEY AUTO_INCREMENT, product_id BIGINT NOT NULL, customer_id BIGINT NOT NULL, rating TINYINT NOT NULL, body VARCHAR(300), FOREIGN KEY (product_id) REFERENCES products(id), FOREIGN KEY (customer_id) REFERENCES customers(id)) AUTO_INCREMENT = 3001;

INSERT INTO customers (name, email, city, plan, created_at)
WITH RECURSIVE n AS (SELECT 1 i UNION ALL SELECT i + 1 FROM n WHERE i < 120), p AS (SELECT i,
  ELT(1 + (i * 7) % 12, 'Asha', 'Mira', 'Leo', 'Noor', 'Ivan', 'Sofia', 'Kenji', 'Amara', 'Tomas', 'Elif', 'Ravi', 'Nina') f,
  ELT(1 + (i * 5 + i DIV 12) % 11, 'Verma', 'Costa', 'Lind', 'Okafor', 'Sato', 'Novak', 'Demir', 'Iyer', 'Moreau', 'Haas', 'Reyes') l FROM n)
SELECT CONCAT(f, ' ', l), LOWER(CONCAT(f, '.', l, i, '@example.com')), ELT(1 + (i * 3) % 7, 'Pune', 'Lisbon', 'Oslo', 'Lagos', 'Osaka', 'Prague', 'Izmir'), ELT(1 + (i * 11) % 5, 'free', 'pro', 'free', 'team', 'free'), TIMESTAMP('2026-01-04 09:12:00') + INTERVAL i * 2 DAY + INTERVAL (i * 37) % 600 MINUTE FROM p;

INSERT INTO products (name, category, price, stock, status) VALUES
('Walnut desk', 'Furniture', 420, 14, 'active'), ('Oak shelf', 'Furniture', 135, 32, 'active'), ('Linen chair', 'Furniture', 210, 0, 'paused'), ('Brass lamp', 'Lighting', 89, 41, 'active'), ('Paper pendant', 'Lighting', 54, 66, 'active'), ('Reading light', 'Lighting', 39, 120, 'active'),
('Wool throw', 'Textiles', 75, 28, 'active'), ('Cotton rug', 'Textiles', 160, 9, 'active'), ('Stone mug', 'Kitchen', 18, 240, 'active'), ('Cast iron pan', 'Kitchen', 64, 37, 'active'), ('Olive board', 'Kitchen', 42, 0, 'paused'), ('Glass carafe', 'Kitchen', 33, 58, 'active');

INSERT INTO orders (customer_id, status, total, items, note, created_at)
WITH RECURSIVE n AS (SELECT 1 i UNION ALL SELECT i + 1 FROM n WHERE i < 1800)
SELECT 1001 + (i * 31) % 120, ELT(1 + (i * 7) % 10, 'paid', 'shipped', 'delivered', 'delivered', 'pending', 'delivered', 'shipped', 'cancelled', 'paid', 'delivered'), 0, 1 + i % 3, IF(i % 9 = 0, ELT(1 + i % 4, 'Leave at the door', 'Gift wrap, please', 'Call before delivery', 'Second floor'), NULL), TIMESTAMP('2026-06-01 08:00:00') + INTERVAL i * 157 MINUTE FROM n;
INSERT INTO order_items (order_id, product_id, quantity, price)
SELECT o.id, p.id, 1 + (o.id + k.k) % 2, p.price FROM orders o JOIN (SELECT 0 k UNION SELECT 1 UNION SELECT 2) k ON k.k < o.items JOIN products p ON p.id = 501 + (o.id * 5 + k.k * 7) % 12;
UPDATE orders o JOIN (SELECT order_id, SUM(quantity * price) t FROM order_items GROUP BY order_id) x ON x.order_id = o.id SET o.total = x.t;
INSERT INTO order_payments (order_id, method, status, amount, paid_at) SELECT id, ELT(1 + id % 3, 'card', 'upi', 'bank'), IF(status = 'cancelled', 'refunded', 'paid'), total, created_at + INTERVAL 3 MINUTE FROM orders WHERE status <> 'pending';
INSERT INTO order_shipments (order_id, carrier, status) SELECT id, ELT(1 + id % 3, 'Northline', 'Postway', 'Swift'), status FROM orders WHERE status IN ('shipped', 'delivered');
INSERT INTO reviews (product_id, customer_id, rating, body) WITH RECURSIVE n AS (SELECT 1 i UNION ALL SELECT i + 1 FROM n WHERE i < 300) SELECT 501 + i % 12, 1001 + (i * 17) % 120, 3 + (i * 7) % 3, ELT(1 + i % 4, 'Exactly as pictured.', 'Good quality, slow delivery.', NULL, 'Would buy again.') FROM n;

CREATE USER demo@'%' IDENTIFIED BY 'demo'; GRANT SELECT, INSERT, UPDATE, DELETE ON shop.* TO demo@'%';
ANALYZE TABLE customers, products, orders, order_items, order_payments, order_shipments, reviews;
