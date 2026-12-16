CREATE TABLE IF NOT EXISTS session_devices (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Session metadata identity',
    session_id BIGINT NOT NULL UNIQUE COMMENT 'Login session',
    browser VARCHAR(20) NOT NULL COMMENT 'Browser family',
    version VARCHAR(32) NOT NULL COMMENT 'Numeric browser version',
    platform VARCHAR(20) NOT NULL COMMENT 'Operating system family',
    created_by BIGINT NOT NULL COMMENT 'Employee',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation UTC',
    updated_by BIGINT NOT NULL COMMENT 'Employee',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Update UTC',
    FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Non-authoritative session display metadata';
