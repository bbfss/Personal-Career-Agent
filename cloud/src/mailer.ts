export interface Mailer {
  sendAlert?(email: string, subject: string, text: string): Promise<void>
  send(email: string, code: string): Promise<void>
}
export class CapturingMailer implements Mailer {
  alerts: { email: string; subject: string; text: string }[] = []
  async sendAlert(email: string, subject: string, text: string) {
    this.alerts.push({ email, subject, text })
  }
  messages: { email: string; code: string }[] = []
  async send(email: string, code: string) {
    this.messages.push({ email, code })
  }
}
export class ResendMailer implements Mailer {
  constructor(
    private key: string,
    private from: string,
  ) {}
  async send(email: string, code: string) {
    return this.sendAlert(email, 'ServiceAgent verification code', 'Your verification code is ' + code + '. It expires in five minutes.')
  }
  async sendAlert(email: string, subject: string, text: string) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + this.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: this.from,
        to: [email],
        subject,
        text,
      }),
    })
    if (!response.ok) throw new Error('Mail delivery failed')
  }
}
