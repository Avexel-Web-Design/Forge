FROM docker.io/library/python:3.11-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt && useradd --create-home cam
COPY . .
USER cam
ENV BAYWATCH_HOSTED=1 EMBED_COOKIES=1 BASE_URL=https://forge.frc7790.com
EXPOSE 8080
CMD ["gunicorn","--bind","0.0.0.0:8080","--workers","1","--timeout","90","frc_cam_gui_app:app"]
