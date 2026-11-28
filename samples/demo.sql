-- 建表：用户与订单
CREATE TABLE users (
  id        SERIAL PRIMARY KEY,
  name      VARCHAR(80) NOT NULL,
  email     VARCHAR(255) UNIQUE,
  created   TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

/* 多行块注释也不会串色 */
CREATE TABLE orders (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT REFERENCES users(id) ON DELETE CASCADE,
  amount     NUMERIC(12, 2) NOT NULL,
  status     VARCHAR(20) DEFAULT 'pending'
);

-- 聚合查询
SELECT u.name,
       COUNT(o.id) AS order_count,
       SUM(o.amount) AS total
  FROM users u
  LEFT JOIN orders o ON o.user_id = u.id
 WHERE u.created >= CURRENT_DATE - INTERVAL '30 days'
 GROUP BY u.id, u.name
 HAVING COUNT(o.id) > 0
 ORDER BY total DESC
 LIMIT 20;

INSERT INTO users (name, email) VALUES ('小明', 'ming@example.com');
