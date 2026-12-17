import { describe, it, expect } from "vitest";
import { flattenPostText } from "../services/post-text";

/** 投稿文は改行なしの 1 行で出す */
describe("flattenPostText", () => {
  it("日本語どうしの改行は詰める", () => {
    expect(flattenPostText("人前デビューの練習台は\nちょうどいい他人（会社）")).toBe(
      "人前デビューの練習台はちょうどいい他人（会社）"
    );
  });

  it("URL の前は空白 1 つにする（リンクとして読まれるように）", () => {
    expect(flattenPostText("子どもは光に願い事、\n大人はLEDを数える\nhttps://cast.image.club/episodes/295/")).toBe(
      "子どもは光に願い事、大人はLEDを数える https://cast.image.club/episodes/295/"
    );
  });

  it("空行や前後の空白もまとめて 1 つにする", () => {
    expect(flattenPostText("三兆。\n\n#295 DJの話\r\n  https://x.example/  \n")).toBe(
      "三兆。 #295 DJの話 https://x.example/"
    );
  });

  it("改行が無ければそのまま", () => {
    expect(flattenPostText("基板を自作する話 https://cast.image.club/episodes/286/")).toBe(
      "基板を自作する話 https://cast.image.club/episodes/286/"
    );
  });
});
