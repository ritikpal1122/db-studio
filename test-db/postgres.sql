CREATE TABLE users (id BIGSERIAL PRIMARY KEY, name VARCHAR(120) NOT NULL);
CREATE TABLE projects (id BIGSERIAL PRIMARY KEY, name VARCHAR(255) NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'active', owner_id BIGINT CONSTRAINT fk_owner REFERENCES users(id));
CREATE INDEX idx_status ON projects (status);
INSERT INTO users (name) VALUES ('Asha'), ('Mira');
INSERT INTO projects (name, status, owner_id) VALUES ('Checkout web', 'active', 1), ('Mobile app', 'paused', 2), ('Public API', 'active', 2);
CREATE TABLE big AS SELECT i AS id FROM generate_series(1, 2000) i;
CREATE ROLE reader LOGIN PASSWORD 'Reader-test-1'; GRANT SELECT ON ALL TABLES IN SCHEMA public TO reader;
CREATE ROLE writer LOGIN PASSWORD 'Writer-test-1'; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO writer; GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO writer;
