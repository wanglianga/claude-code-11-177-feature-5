FROM python:3.12-slim

WORKDIR /app
COPY lab.py /app/lab.py
COPY dist/ /app/dist/

EXPOSE 8000
# 与本地开发同一入口：静态托管 dist/ 发布版
CMD ["python", "lab.py", "dist", "--host", "0.0.0.0", "--port", "8000"]
