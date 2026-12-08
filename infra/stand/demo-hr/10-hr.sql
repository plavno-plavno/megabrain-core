-- Демо-база «Кадры» (MySQL) для подключения через MCP Toolbox. Только локальный стенд.
SET NAMES utf8mb4;
CREATE TABLE departments (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL, head VARCHAR(100));
CREATE TABLE employees (
  id INT AUTO_INCREMENT PRIMARY KEY, full_name VARCHAR(150) NOT NULL, position VARCHAR(100) NOT NULL,
  department_id INT NOT NULL, email VARCHAR(150) NOT NULL UNIQUE, hired_at DATE NOT NULL,
  FOREIGN KEY (department_id) REFERENCES departments(id)
);
CREATE TABLE vacations (
  employee_id INT NOT NULL, year INT NOT NULL, days_total INT NOT NULL, days_used INT NOT NULL DEFAULT 0,
  PRIMARY KEY (employee_id, year), FOREIGN KEY (employee_id) REFERENCES employees(id)
);
INSERT INTO departments VALUES (1,'Продажи','Ирина Козлова'),(2,'Склад и логистика','Павел Орлов'),(3,'Бухгалтерия','Елена Морозова'),(4,'ИТ','Андрей Волков');
INSERT INTO employees (full_name, position, department_id, email, hired_at) VALUES
  ('Ирина Козлова','Руководитель отдела продаж',1,'kozlova@acme.local','2019-03-11'),
  ('Дмитрий Соколов','Менеджер по продажам',1,'sokolov@acme.local','2021-06-01'),
  ('Анна Лебедева','Менеджер по продажам',1,'lebedeva@acme.local','2023-02-15'),
  ('Павел Орлов','Начальник склада',2,'orlov@acme.local','2018-09-03'),
  ('Сергей Новиков','Кладовщик',2,'novikov@acme.local','2022-04-18'),
  ('Елена Морозова','Главный бухгалтер',3,'morozova@acme.local','2017-01-23'),
  ('Ольга Павлова','Бухгалтер',3,'pavlova@acme.local','2024-08-05'),
  ('Андрей Волков','Руководитель ИТ',4,'volkov@acme.local','2020-11-30');
INSERT INTO vacations VALUES (1,2026,28,21),(2,2026,28,14),(3,2026,28,3),(4,2026,28,28),(5,2026,28,10),(6,2026,31,24),(7,2026,28,0),(8,2026,28,17);
