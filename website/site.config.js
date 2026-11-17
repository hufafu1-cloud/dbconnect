// DBPanda 官网配置 —— 发版或换下载源时只需要改这个文件。
window.DBPANDA_SITE = {
  // 页面上显示的版本号
  version: 'v2.8.2',

  // 下载线路。最终地址 = 线路前缀 + 文件名（如 DBPanda-Setup.exe）。
  // 如果把安装包传到了自己的阿里云 OSS / CDN，把 mirror 改成那个目录即可，例如：
  //   mirror: 'https://download.example.com/dbpanda/latest/'
  routes: {
    mirror: 'https://gh-proxy.com/https://github.com/hufafu1-cloud/dbconnect/releases/latest/download/',
    github: 'https://github.com/hufafu1-cloud/dbconnect/releases/latest/download/'
  },

  // 备案信息。阿里云大陆节点上线前必须填写 ICP 备案号；留空则不显示。
  icp: '',            // 例如 '豫ICP备2026000000号-1'
  gongan: '',         // 例如 '豫公网安备 41000000000000号'
  gonganUrl: ''       // 公安备案查询链接
};
