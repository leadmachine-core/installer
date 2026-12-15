// Shared success/failure vocabularies for both the browser engine and the
// HTTP fast lane, so a submission is judged by exactly the same rules either way.
export const SUCCESS_SIGNALS = [
  'thank you', 'thanks for contacting', 'thanks for reaching out', 'thanks for submitting',
  'thanks for getting in touch', 'message has been sent', 'message was sent',
  'message was successfully sent', 'message successfully sent', 'message received',
  'your message was successfully sent', 'your message has been sent', 'we have received your',
  'we have received', 'we will contact you', 'we will be in touch', 'we' + "'" + 'll be in touch',
  'will get back to you', 'we will get back to you', 'we' + "'" + 'll get back to you',
  'submission was successful', 'submitted successfully', 'form submitted', 'inquiry received',
  'request received', 'quote request sent', 'we' + "'" + 've received your message',
  'will contact you shortly', 'in touch shortly', 'your submission has been received',
  'submission has been received', 'has been received', 'thank you for submitting',
  'thank you for your submission', 'thank you for your request', 'we will respond shortly',
  'message sent', 'sent successfully',
  // Additional real-world confirmation phrases (CF7, Forminator, Formidable,
  // Gravity Forms, Elementor, custom thank-you pages).
  'thank you for your message', 'thank you for your inquiry', 'thank you for your enquiry',
  'has been sent', 'has been successfully submitted', 'successfully submitted',
  'your inquiry has been sent', 'your enquiry has been sent', 'your request has been sent',
  'message has been received', 'we have received your message', 'we have received your request',
  'submission received', 'form received', 'thank you for contacting',
  'thanks for your message', 'we will be in touch soon', 'we will get back to you soon',
  'message sent successfully', 'successfully sent', 'request submitted', 'inquiry submitted'
];

export const ERROR_SIGNALS = [
  'please fill out this field', 'this field is required', 'there was an error',
  'submission failed', 'captcha', 'recaptcha', 'turnstile', 'invalid email', 'correct errors',
  'validation error', 'there was a problem', 'invalid selection',
  'please review the fields below', 'suspected as abusive usage',
  'the captcha field cannot be blank', 'please enter your name', 'please enter your message',
  'oops, there was an error sending your message', 'one or more fields have an error',
  'could you please try again'
];

export function findSuccess(text) {
  const t = String(text || '').toLowerCase();
  for (const s of SUCCESS_SIGNALS) if (t.includes(s)) return s;
  return null;
}

export function findError(text) {
  const t = String(text || '').toLowerCase();
  for (const s of ERROR_SIGNALS) if (t.includes(s)) return s;
  return null;
}
