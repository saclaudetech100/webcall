// PM2 process file.  pm2 start ecosystem.config.js
//
// Exactly ONE instance in fork mode: call state (who is online, who is ringing whom)
// lives in this process's memory. Cluster mode would split users across processes
// that cannot see each other.
module.exports = {
  apps: [
    {
      name: 'webcall',
      script: 'server/index.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      env: { NODE_ENV: 'production' },
      max_memory_restart: '300M',
      kill_timeout: 5000,
      restart_delay: 2000,
      max_restarts: 20,
      time: true,
    },
  ],
};
