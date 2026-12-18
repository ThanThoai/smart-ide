---
id: feature-delivery
description: "Từ ticket đến PR: phân tích → thiết kế → code → test → review"
inputs:
  ticket: { type: string, required: true }
---
Mọi bước làm việc trong cùng một worktree. Trích dẫn tri thức đã dùng.

## analyze
```yaml
agent: analyst
outputs: [summary, affected_modules]
```
Phân tích yêu cầu: {{inputs.ticket}}. Liệt kê tri thức liên quan.

## design
```yaml
agent: architect
format: plan
checkpoint: approve
```
Đề xuất thiết kế cho {{steps.analyze.summary}}

## implement
```yaml
agent: coder
skills: [db-migration]
when: "{{steps.design.approved}}"
```
Hiện thực thiết kế đã duyệt.

## test
```yaml
agent: coder
retry: { max: 3 }
```
Chạy test, sửa lỗi tối đa 3 vòng.

## review
```yaml
agent: reviewer
format: review
checkpoint: approve
```
Review toàn bộ thay đổi của lần chạy này.
