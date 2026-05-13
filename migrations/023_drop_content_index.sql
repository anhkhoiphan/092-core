-- Migration 023: Xóa chỉ mục idx_messages_content gây lỗi khi lưu tin nhắn dài
-- Lỗi: index row size exceeds btree version 4 maximum 2704

DROP INDEX IF EXISTS idx_messages_content;

-- Ghi chú: Không nên tạo index B-tree trực tiếp trên cột TEXT dài. 
-- Nếu cần tìm kiếm toàn văn, nên sử dụng GIN index với tsvector.
