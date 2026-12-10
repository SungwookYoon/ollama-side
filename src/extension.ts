import * as vscode from 'vscode';
import { ChatView } from './chatView';

export function activate(context: vscode.ExtensionContext) {
  const chat = new ChatView(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatView.viewType, chat, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('ollamaSide.open', () => chat.reveal()),
    vscode.commands.registerCommand('ollamaSide.newChat', () => chat.newChat()),
    vscode.commands.registerCommand('ollamaSide.history', () => chat.showHistory()),
    vscode.commands.registerCommand('ollamaSide.selectModel', () => chat.selectModel()),
    vscode.commands.registerCommand('ollamaSide.settings', () => chat.openSettings()),
    vscode.commands.registerCommand('ollamaSide.stop', () => chat.stop()),
    vscode.commands.registerCommand('ollamaSide.addSelection', () => chat.addSelection()),
    vscode.commands.registerCommand('ollamaSide.explainSelection', () => chat.quick('explain')),
    vscode.commands.registerCommand('ollamaSide.fixSelection', () => chat.quick('fix')),
    vscode.commands.registerCommand('ollamaSide.polishSelection', () => chat.quick('polish'))
  );
  return chat;
}

export function deactivate() {}
