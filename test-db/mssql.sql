IF DB_ID('shop') IS NULL CREATE DATABASE shop;
IF DB_ID('secrets') IS NULL CREATE DATABASE secrets;
GO
USE secrets;
CREATE TABLE salaries (amount INT); INSERT INTO salaries VALUES (42);
GO
USE shop;
CREATE TABLE users (id BIGINT IDENTITY PRIMARY KEY, name NVARCHAR(120) NOT NULL);
CREATE TABLE projects (id BIGINT IDENTITY PRIMARY KEY, name NVARCHAR(255) NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'active', owner_id BIGINT CONSTRAINT fk_owner REFERENCES users(id), INDEX idx_status (status));
INSERT INTO users (name) VALUES ('Asha'), ('Mira');
INSERT INTO projects (name, status, owner_id) VALUES ('Checkout web', 'active', 1), ('Mobile app', 'paused', 2), ('Public API', 'active', 2);
CREATE TABLE big (id INT PRIMARY KEY);
INSERT INTO big SELECT TOP 2000 ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) FROM sys.all_objects a CROSS JOIN sys.all_objects b;
CREATE LOGIN writer WITH PASSWORD = 'Writer-test-1', CHECK_POLICY = OFF; CREATE USER writer FOR LOGIN writer; ALTER ROLE db_datareader ADD MEMBER writer; ALTER ROLE db_datawriter ADD MEMBER writer;
CREATE LOGIN reader WITH PASSWORD = 'Reader-test-1', CHECK_POLICY = OFF; CREATE USER reader FOR LOGIN reader; ALTER ROLE db_datareader ADD MEMBER reader; GRANT SHOWPLAN TO reader;
GO
USE secrets;
CREATE USER reader FOR LOGIN reader; ALTER ROLE db_datareader ADD MEMBER reader;
GO
