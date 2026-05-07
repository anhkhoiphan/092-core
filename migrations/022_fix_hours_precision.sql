-- Chuyển đổi hours_since_active sang FLOAT để giữ độ chính xác phút/giây
ALTER TABLE at_risk_snapshots 
ALTER COLUMN hours_since_active TYPE FLOAT;
