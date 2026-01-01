import * as https from 'https';
import { URL } from 'url';

export class JiraClient {
  site: string;
  auth: string;

  constructor(site: string, email: string, apiToken: string) {
    this.site = site.replace(/\/$/, '');
    this.auth = 'Basic ' + Buffer.from(`${email}:${apiToken}`).toString('base64');
  }

  private post(path: string, body: any): Promise<any> {
    return new Promise((resolve, reject) => {
      try {
        const url = new URL(this.site);
        const opts: https.RequestOptions = {
          hostname: url.hostname,
          protocol: url.protocol,
          port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path: (url.pathname === '/' ? '' : url.pathname) + path,
          method: 'POST',
          headers: {
            'Authorization': this.auth,
            'Content-Type': 'application/json',
            'Accept': 'application/json'
          }
        };

        const req = https.request(opts, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.from(c)));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
              try { resolve(JSON.parse(text || '{}')); } catch { resolve(text); }
            } else {
              reject(new Error(`HTTP ${res.statusCode}: ${text}`));
            }
          });
        });

        req.on('error', (err) => reject(err));
        req.write(JSON.stringify(body));
        req.end();
      } catch (err) {
        reject(err);
      }
    });
  }

  async createWorklog(issueKey: string, startedISO: string, timeSpentSeconds: number, comment: object = {}): Promise<any> {
    // Jira expects started like: 2020-06-05T14:00:00.000+0000
    const dt = new Date(startedISO);
    const iso = dt.toISOString();
    const started = iso.replace('Z', '+0000');

    const body: any = {
      comment,
      started,
      timeSpentSeconds
    };

    const path = `/rest/api/3/issue/${encodeURIComponent(issueKey)}/worklog`;
    return this.post(path, body);
  }
}

export default JiraClient;
