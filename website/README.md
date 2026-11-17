# DBPanda 官网

纯静态站点，没有构建步骤，也不依赖任何外部 CDN（字体、图片全部在本目录内），
整个目录原样上传即可。

```
website/
├── index.html        页面
├── styles.css        样式
├── main.js           交互（首屏演示、截图切换、下载线路）
├── site.config.js    版本号、下载地址、备案号 —— 日常只改这个文件
└── assets/           图标、截图（WebP）、JetBrains Mono 字体
```

## 本地预览

```bash
python -m http.server 4173 --directory website
```

然后打开 <http://localhost:4173>。

## 日常维护

| 要做的事 | 改哪里 |
|---|---|
| 发了新版本 | `site.config.js` 的 `version`；安装包体积有明显变化时改 `index.html` 下载区的 `<small>` |
| 安装包改放到自己的 OSS / CDN | `site.config.js` 的 `routes.mirror` 改成那个目录的地址（以 `/` 结尾） |
| 填备案号 | `site.config.js` 的 `icp` / `gongan` / `gonganUrl`，留空则页脚不显示 |
| 换截图 | 替换 `assets/shots/*.webp`；尺寸变了要同步改 `main.js` 里的 `shotSize` |

下载链接固定指向 GitHub Releases 的 `latest/download/<文件名>`，发新版后不需要改链接。

## 部署到阿里云

大陆节点对外提供网站服务前，域名必须完成 **ICP 备案**，并把备案号填进 `site.config.js`。

### 方式一：OSS 静态网站托管（推荐，不用维护服务器）

1. 在 OSS 控制台创建 Bucket，读写权限选「公共读」。
2. 「数据管理 → 静态页面」里把默认首页设为 `index.html`。
3. 上传本目录全部文件（保持目录结构）。用 ossutil 的话：

   ```bash
   ossutil cp -r website/ oss://你的Bucket名/ --update
   ```

4. 「Bucket 配置 → 域名管理」绑定自己的域名，按提示添加 CNAME 解析。
   OSS 默认域名访问 HTML 会被强制下载，**必须绑定自定义域名**才能正常打开网页。
5. 在域名管理里上传 SSL 证书开启 HTTPS（阿里云有免费的单域名证书）。
6. 可选：再套一层 CDN，源站选这个 Bucket。

### 方式二：ECS + Nginx

把本目录上传到服务器（例如 `/var/www/dbpanda`），Nginx 配置：

```nginx
server {
    listen 443 ssl http2;
    server_name 你的域名;

    ssl_certificate     /etc/nginx/ssl/你的域名.pem;
    ssl_certificate_key /etc/nginx/ssl/你的域名.key;

    root /var/www/dbpanda;
    index index.html;

    gzip on;
    gzip_types text/css application/javascript image/svg+xml;

    # 图片和字体基本不变，长缓存；页面与脚本短缓存，改了马上生效
    location /assets/ { expires 30d; add_header Cache-Control "public"; }
    location ~* \.(html|css|js)$ { expires 10m; }
}

server {
    listen 80;
    server_name 你的域名;
    return 301 https://$host$request_uri;
}
```

记得在 ECS 安全组里放行 80 和 443 端口。

## 关于下载线路

页面默认走 `gh-proxy.com` 加速，访客可以在下载区切到「GitHub 直连」。
第三方加速站不保证长期可用，访问量上来以后，建议把安装包同步到自己的 OSS，
再把 `routes.mirror` 指过去 —— 页面其它地方都不用动。
